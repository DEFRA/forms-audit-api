import { FormMetricName, FormStatus } from '@defra/forms-model'
import { sub } from 'date-fns'

import { getErrorMessage } from '~/src/helpers/error-message.js'
import { logger } from '~/src/helpers/logging/logger.js'
import { client } from '~/src/mongo.js'
import {
  adjustEarliestDate,
  getAllFormMetricsFilter
} from '~/src/repositories/metrics-repository-helper.js'
import {
  getAllOverviewMetrics,
  getAllTimelineMetrics,
  getDrilldownRecords,
  getFormTimelineMetricsCursor,
  getMetricTotals
} from '~/src/repositories/metrics-repository.js'
import {
  calcAverages,
  constructPeriodTimeslots,
  createFormMap,
  emptyFormMetrics,
  getMetricCalcType
} from '~/src/service/metrics-helper.js'
import {
  handleAllTimeslots,
  handleDraftSubmissions,
  handleLiveSubmissions
} from '~/src/service/metrics-totals.js'

/**
 * @typedef {object} FilterCriteria
 * @property {string} [searchText] - text to search within a form name
 * @property {string[]} [status] - array of statuses
 * @property {string[]} [org] - arrays of organisations
 * @property {string} [language] - optional language used at the point of submission
 */

const allowedMetricNames = new Set(Object.values(FormMetricName))

/**
 * @param {WithId<FormTimelineMetric>} metric
 * @param { string | undefined } language
 * @returns {boolean}
 */
function shouldSkip(metric, language) {
  return (
    (metric.metricName === FormMetricName.FormsInDraft &&
      language !== metric.language) ||
    !allowedMetricNames.has(metric.metricName)
  )
}

/**
 * Update metric totals by summing metrics within given windows
 * @param {Date} reportingDate
 * @param { string | undefined } language
 * @param {ClientSession} session
 * @param {string} [formId] - supplied if calcs are for a specific form
 * @returns {Promise<FormTotalsMetric>}
 */
export async function recalcFormMetrics(
  reportingDate,
  language,
  session,
  formId
) {
  const timeslots = constructPeriodTimeslots(reportingDate)

  const maps = {
    formSubmissionsMapDraft: /** @type {Map<string, number>} */ (new Map()),
    formSubmissionsMapLive: /** @type {Map<string, number>} */ (new Map()),
    formDaysToPublishMap: /** @type {Map<string, number>} */ (new Map()),
    formRepublishedMap: /** @type {Map<string, number>} */ (new Map())
  }

  const totals = /** @type {FormTotalsMetric} */ ({
    last7Days: {},
    prev7Days: {},
    last30Days: {},
    prev30Days: {},
    lastYear: {},
    prevYear: {},
    allTime: {}
  })

  /** @type { Date | undefined } */
  let earliestDataDate

  const metricCursor = getFormMetricsCursor(formId, language, session)

  for await (const metric of metricCursor) {
    // FormsInDraft needs special attention since the cursor will return values from 'all' and other languages (e.g. Welsh),
    // therefore the totals must only use the relevant value for the language (or no language)
    // Also skip metrics that aren't form metrics
    if (shouldSkip(metric, language)) {
      continue
    }

    const metricCalcType = getMetricCalcType(metric.metricName)

    if (metric.metricName === FormMetricName.Submissions) {
      // Live submissions
      handleLiveSubmissions(metric, maps.formSubmissionsMapLive)

      // Draft submissions
      handleDraftSubmissions(metric, maps.formSubmissionsMapDraft)

      // Find earliest submission
      const createdAtSubmission = new Date(metric.createdAt)
      earliestDataDate = adjustEarliestDate(
        earliestDataDate,
        createdAtSubmission
      )
    }

    if (metric.metricName === FormMetricName.TimeToPublish) {
      maps.formDaysToPublishMap.set(metric.formId, metric.metricValue)
    }
    if (metric.metricName === FormMetricName.FormsRePublished) {
      const formTotalSoFar = maps.formRepublishedMap.get(metric.formId) ?? 0
      maps.formRepublishedMap.set(
        metric.formId,
        formTotalSoFar + metric.metricValue
      )
    }

    // Update windowed metrics
    const createdAt = new Date(metric.createdAt)

    handleAllTimeslots(metric, totals, metricCalcType, createdAt, timeslots)
  }
  totals.liveSubmissions = Object.fromEntries(maps.formSubmissionsMapLive)
  totals.draftSubmissions = Object.fromEntries(maps.formSubmissionsMapDraft)
  totals.daysToPublish = Object.fromEntries(maps.formDaysToPublishMap)
  totals.republished = Object.fromEntries(maps.formRepublishedMap)
  // Approximate implementation date as fallback if no submissions found
  totals.earliestDate = earliestDataDate ?? new Date('2025-12-01')
  if (language) {
    totals.language = language
  }
  const finalTotals = calcAverages(totals)

  return finalTotals
}

/**
 * Generates a report based on the stored metrics
 * @param {FilterCriteria} filter
 */
export async function generateReport(filter) {
  const session = client.startSession()

  try {
    // Get metrics per form
    const overview = await getAllOverviewMetrics(filter, session).toArray()

    // Get summary tiles
    const totals = await getMetricTotals(filter.language, session)
    // Apply extra columns: submissionsCount, re-published, daysToPublish
    const overviewFull = applyExtraColumns({ overview, totals })

    return {
      overview: overviewFull,
      totals
    }
  } catch (err) {
    logger.error(
      err,
      `Failed to generate report - metrics records are probably missing - ${getErrorMessage(err)}`
    )
    return emptyFormMetrics()
  } finally {
    await session.endSession()
  }
}

/**
 * Generates a report for a single form, based on the stored metrics
 * @param {string} formId
 * @param { string | undefined } language
 */
export async function generateReportForForm(formId, language) {
  const session = client.startSession()

  try {
    const yesterday = sub(new Date(), { days: 1 })

    const totals = await recalcFormMetrics(yesterday, language, session, formId)

    // Determine the full date range (from = earliestDate, to = updatedAt)
    // of when submissions have been collected (not just for this for form but
    // across the system), so the user can be shown when the system started
    // storing submissions.
    const { earliestDate, updatedAt } = await getMetricTotals(language, session)
    totals.earliestDate = earliestDate
    totals.updatedAt = updatedAt

    return {
      totals
    }
  } finally {
    await session.endSession()
  }
}

/**
 * Generates a drilldown report (sub-details of a tile)
 * @param {string} period
 * @param {FormMetricName} metricName
 * @param { string | undefined } language
 */
export async function generateDrilldownReport(period, metricName, language) {
  const session = client.startSession()

  try {
    const drilldownRows = await getDrilldownRecords(
      period,
      metricName,
      language,
      session
    )
    return {
      drilldownRows
    }
  } finally {
    await session.endSession()
  }
}

/**
 * @param {{ overview: FormOverviewMetric[], totals: FormTotalsMetric}} metrics
 */
export function applyExtraColumns(metrics) {
  // Create a map of certain counts per form for quicker lookups
  const submissionCountsLive = createFormMap(metrics.totals.liveSubmissions)
  const submissionCountsDraft = createFormMap(metrics.totals.draftSubmissions)
  const formDaysToPublish = createFormMap(metrics.totals.daysToPublish)
  const formRepublished = createFormMap(metrics.totals.republished)

  return metrics.overview.map((metric) => ({
    featureMetrics: metric.featureMetrics,
    summaryMetrics: {
      ...metric.summaryMetrics,
      daysToPublish:
        metric.formStatus === FormStatus.Live
          ? (formDaysToPublish.get(metric.formId) ?? 0)
          : undefined,
      republished:
        metric.formStatus === FormStatus.Live
          ? (formRepublished.get(metric.formId) ?? 0)
          : undefined
    },
    formId: metric.formId,
    formName: /** @type {string} */ (metric.summaryMetrics.name),
    formStatus: metric.formStatus,
    submissionsCount:
      (metric.formStatus === FormStatus.Live
        ? submissionCountsLive.get(metric.formId)
        : submissionCountsDraft.get(metric.formId)) ?? 0
  }))
}

/**
 * Returns a cursor for the form metrics based on the form ID and language.
 * @param { string | undefined } formId
 * @param { string | undefined } language
 * @param {ClientSession} session
 */
function getFormMetricsCursor(formId, language, session) {
  return formId
    ? getFormTimelineMetricsCursor(formId, language, session)
    : getAllTimelineMetrics(getAllFormMetricsFilter(language), session)
}

/**
 * @import { ClientSession, WithId } from 'mongodb'
 * @import { FormOverviewMetric, FormTimelineMetric, FormTotalsMetric } from '@defra/forms-model'
 */
