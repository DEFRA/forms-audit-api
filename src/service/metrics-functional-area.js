import {
  CopyFormMetricName,
  CopyPageMetricName,
  FormMetricType,
  FormStatus,
  FunctionalAreaType
} from '@defra/forms-model'
import { subDays } from 'date-fns'

import { client } from '~/src/mongo.js'
import { getAuditRecordsOfType } from '~/src/repositories/audit-record-repository.js'
import { saveFunctionalAreaTimelineMetrics } from '~/src/repositories/metrics-func-area-repository.js'
import { adjustEarliestDate } from '~/src/repositories/metrics-repository-helper.js'
import {
  getAllOverviewMetrics,
  getAllTimelineMetrics,
  getFunctionalAreaMetricFromPreviousDay,
  getFunctionalAreaMetricTotals
} from '~/src/repositories/metrics-repository.js'
import {
  CalculationTypes,
  calcAverages,
  constructPeriodTimeslots,
  createFormMap,
  emptyFunctionalAreaMetrics,
  getMetricCalcType,
  getMetricFormId,
  getMetricFormStatus,
  getMetricValueFunc,
  isSubmission
} from '~/src/service/metrics-helper.js'
import {
  handleAllTimeslots,
  handleDraftSubmissions,
  handleLiveSubmissions
} from '~/src/service/metrics-totals.js'

/**
 * Collect functional area metrics from audit events by type
 * @param {AuditEventMessageType} queryType
 * @param {FunctionalAreaMetricName} metricName
 * @param {Date} reportingDate
 * @param {ClientSession} session
 * @param {FormDefinitionRequestType} [requestType]
 */
export async function collectFunctionalAreaMetricsFromAuditByType(
  queryType,
  metricName,
  reportingDate,
  session,
  requestType
) {
  const calcType = getMetricCalcType(metricName)

  // Work through the audit records from earliest in the day to latest
  const cursor = getAuditRecordsOfType(
    queryType,
    requestType,
    reportingDate,
    undefined,
    session,
    { createdAt: 1 }
  )

  if (calcType === CalculationTypes.Snapshot) {
    // Snapshot calculations
    await processSnapshotMetric(cursor, metricName, reportingDate, session)
  } else {
    // Non-snapshot metrics can be cycled through with no special processing
    await processNonSnapshotMetric(cursor, metricName, session)
  }
}

/**
 * Simple processing for non-snapshot metrics
 * @param {FindCursor<WithId<AuditRecordInput>>} cursor
 * @param {FunctionalAreaMetricName} metricName
 * @param {ClientSession} session
 */
async function processNonSnapshotMetric(cursor, metricName, session) {
  // Non-snapshot metrics can be cycled through with no special processing
  for await (const created of cursor) {
    const formId = getMetricFormId(metricName, created)
    const formStatus = getMetricFormStatus(metricName, created)
    const metric = /** @type {FunctionalAreaTimelineMetric} */ ({
      metricName,
      metricValue: 1,
      createdAt: created.createdAt,
      ...(formId ? { formId } : {}),
      ...(formStatus ? { formStatus } : {})
    })
    await saveFunctionalAreaTimelineMetrics(metric, session)
  }
}

/**
 * @param {FindCursor<WithId<AuditRecordInput>>} cursor
 * @param {FunctionalAreaMetricName} metricName
 * @param {Date} reportingDate
 * @param {ClientSession} session
 */
async function processSnapshotMetric(
  cursor,
  metricName,
  reportingDate,
  session
) {
  // Read functional area metric so far from previous day
  // The daily metric record contains all the formId's where the property is enabled (in metric.metricContext)
  const prevDayMetric = await getFunctionalAreaMetricFromPreviousDay(
    subDays(reportingDate, 1),
    metricName,
    session
  )

  const metricValueFunc = getMetricValueFunc(metricName)
  const prevFormIds = /** @type {string[]} */ (
    prevDayMetric?.metricContext?.formIds ?? []
  )
  const currentFormSet = /** @type {Set<string>} */ (new Set(prevFormIds))
  for await (const snapshot of cursor) {
    if (snapshot.data && 'formId' in snapshot.data) {
      const formId = snapshot.data.formId
      const metricValue = metricValueFunc(snapshot)
      if (metricValue === 0) {
        currentFormSet.delete(formId)
      } else if (metricValue === 1) {
        currentFormSet.add(formId)
      } else {
        // Do nothing - to keep Sonar happy
      }
    }
  }
  const total = currentFormSet.size
  const snapshotMetric = /** @type {FunctionalAreaTimelineMetric} */ ({
    type: FormMetricType.TimelineMetric,
    metricName,
    metricValue: total,
    metricContext: {
      formIds: Array.from(currentFormSet)
    },
    createdAt: reportingDate
  })
  await saveFunctionalAreaTimelineMetrics(snapshotMetric, session)
}

/**
 * Generates a report of functional area events
 * @param {Date} reportingDate
 * @param {FunctionalAreaType} area
 * @param {FunctionalAreaMetricName[]} allowedMetricNames
 * @param {ClientSession} session
 * @returns {Promise<FunctionalAreaTotalsMetric>}
 */
export async function recalcFunctionalAreaMetrics(
  reportingDate,
  area,
  allowedMetricNames,
  session
) {
  const timeslots = constructPeriodTimeslots(reportingDate)

  const formSubmissionsMapDraft = /** @type {Map<string, number>} */ (new Map())
  const formSubmissionsMapLive = /** @type {Map<string, number>} */ (new Map())

  const totals = /** @type {FunctionalAreaTotalsMetric} */ ({
    last7Days: {},
    prev7Days: {},
    last30Days: {},
    prev30Days: {},
    lastYear: {},
    prevYear: {},
    allTime: {},
    area
  })

  /** @type { Date | undefined } */
  let earliestDataDate

  const metricCursor = getAllTimelineMetrics(
    {
      metricName: { $in: allowedMetricNames },
      language: { $exists: false }
    },
    session
  ).sort({ createdAt: 1 })

  for await (const metric of metricCursor) {
    const createdAt = new Date(metric.createdAt)
    // Find earliest metric
    earliestDataDate = adjustEarliestDate(earliestDataDate, createdAt)

    if (isSubmission(metric)) {
      // Live submissions
      handleLiveSubmissions(metric, formSubmissionsMapLive)

      // Draft submissions
      handleDraftSubmissions(metric, formSubmissionsMapDraft)

      // Only count live submissions for timeslot figures
      if (metric.formStatus === FormStatus.Live) {
        handleAllTimeslots(
          metric,
          totals,
          CalculationTypes.Accumulation,
          createdAt,
          timeslots
        )
      }
    } else {
      // Handle non-submission metrics for functional areas
      const calcType = getMetricCalcType(metric.metricName)
      handleAllTimeslots(metric, totals, calcType, createdAt, timeslots)
    }
  }

  totals.liveSubmissions = Object.fromEntries(formSubmissionsMapLive)
  totals.draftSubmissions = Object.fromEntries(formSubmissionsMapDraft)
  // Approximate implementation date as fallback if no submissions found
  totals.earliestDate = earliestDataDate ?? new Date('2025-12-01')
  const finalTotals = calcAverages(totals)

  return finalTotals
}

/**
 * How the forms in each functional area are selected: by a form feature (featureText), or,
 * for designer actions, by the forms that appear in the per-form counts of a metric (metricName)
 * @type {Record<FunctionalAreaType, { featureText: string, metricName: FunctionalAreaMetricName | undefined }>}
 */
const FunctionalAreaFeatureMap = {
  [FunctionalAreaType.Signin]: {
    featureText: 'no-metric-required',
    metricName: undefined
  },
  [FunctionalAreaType.CopyAnswers]: {
    featureText: 'Copy answers',
    metricName: undefined
  },
  [FunctionalAreaType.CopyPage]: {
    featureText: 'Copy page',
    metricName: CopyPageMetricName.CopyPage
  },
  [FunctionalAreaType.CopyForm]: {
    featureText: 'Copy form',
    metricName: CopyFormMetricName.CopyForm
  }
}

/**
 * Designer actions (e.g. copy page, copy form) are not form features, so forms are selected
 * by whether they appear in the all-time per-form counts of the metric. A form can have both a draft
 * and a live overview record: only the most recently updated one is kept, as just the
 * form details (name, slug, organisation) are needed.
 * @template {FormOverviewMetric} T
 * @param {T[]} overview - overview metrics, sorted by most recently updated first
 * @param {FunctionalAreaTotalsMetric} totals
 * @param {FunctionalAreaMetricName} metricName - the metric holding the per-form counts
 * @returns {T[]}
 */
export function getFormsWithFunctionalAreaActivity(
  overview,
  totals,
  metricName
) {
  // A metric has no entry until there has been activity for it
  const allTime =
    /** @type { Partial<Record<FunctionalAreaMetricName, FunctionalAreaTotalMetric>> | undefined } */ (
      totals.allTime
    )
  const activeFormIds = new Set(
    Object.keys(allTime?.[metricName]?.countsPerForm ?? {})
  )

  /** @type {Map<string, T>} */
  const formsById = new Map()
  for (const form of overview) {
    if (activeFormIds.has(form.formId) && !formsById.has(form.formId)) {
      formsById.set(form.formId, form)
    }
  }

  return Array.from(formsById.values())
}

/**
 * Generates a report based on the stored metrics for a functional area
 * @param {FunctionalAreaType} area - The functional area sub-type for which to generate the report
 */
export async function generateFunctionalAreaReport(area) {
  const session = client.startSession()

  const feature = FunctionalAreaFeatureMap[area]
  const featureText = feature.featureText

  try {
    // Get summary tiles
    const totals =
      (await getFunctionalAreaMetricTotals(area, session)) ??
      emptyFunctionalAreaMetrics(area).totals

    const overview = await getAllOverviewMetrics({}, session).toArray()

    const functionalAreaMetricName = feature.metricName
    const formsInFunctionalArea = functionalAreaMetricName
      ? getFormsWithFunctionalAreaActivity(
          overview,
          totals,
          functionalAreaMetricName
        )
      : overview.filter((form) =>
          Object.keys(form.featureMetrics.features).includes(featureText)
        )

    // Apply extra columns: submissionsCount + form details
    const overviewFull = applySubmissionCountsForFunctionalArea({
      overview: formsInFunctionalArea,
      totals
    })

    return {
      totals,
      overview: overviewFull
    }
  } finally {
    await session.endSession()
  }
}

/**
 * @param {{ overview: FormOverviewMetric[], totals: FunctionalAreaTotalsMetric}} metrics
 * @returns {Omit<FormOverviewMetric, 'type' | 'updatedAt'>[]}
 */
export function applySubmissionCountsForFunctionalArea(metrics) {
  // Create a map of certain counts per form for quicker lookups
  const submissionCountsLive = createFormMap(metrics.totals.liveSubmissions)
  const submissionCountsDraft = createFormMap(metrics.totals.draftSubmissions)

  return metrics.overview.map((metric) => ({
    featureMetrics: metric.featureMetrics,
    summaryMetrics: metric.summaryMetrics,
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
 * @import { ClientSession, FindCursor, WithId } from 'mongodb'
 * @import { AuditEventMessageType, AuditRecordInput, FormDefinitionRequestType, FormOverviewMetric, FunctionalAreaMetricName, FunctionalAreaTimelineMetric, FunctionalAreaTotalMetric, FunctionalAreaTotalsMetric } from '@defra/forms-model'
 */
