import {
  AuditEventMessageType,
  FormMetricName,
  FormStatus,
  FunctionalAreaType
} from '@defra/forms-model'
import { add, differenceInDays, min, sub, subDays } from 'date-fns'

import { config } from '~/src/config/index.js'
import { WELSH } from '~/src/constants.js'
import { getErrorMessage } from '~/src/helpers/error-message.js'
import { logger } from '~/src/helpers/logging/logger.js'
import { client } from '~/src/mongo.js'
import { getAuditRecordsOfType } from '~/src/repositories/audit-record-repository.js'
import { clearMetricsData } from '~/src/repositories/metrics-job-repository.js'
import {
  adjustEarliestDate,
  getAllFormMetricsFilter,
  getFirstDraft,
  getLanguageFilter,
  isFirstPublish
} from '~/src/repositories/metrics-repository-helper.js'
import {
  deleteFormOverviewMetrics,
  getAllOverviewMetrics,
  getAllTimelineMetrics,
  getDrilldownRecords,
  getFormTimelineMetricsCursor,
  getMetricTotals,
  getNumberOfFormsInDraft,
  saveFormOverviewMetrics,
  saveFormTimelineMetrics,
  updateFunctionalAreaMetricTotals,
  updateMetricTotals
} from '~/src/repositories/metrics-repository.js'
import {
  getJsonFromManager,
  getJsonFromSubmissions
} from '~/src/service/metrics-call-wrapper.js'
import {
  allowedCopyAnswersMetricNames,
  collectCopyAnswersMetricsFromAudit
} from '~/src/service/metrics-copy-answers.js'
import {
  allowedCopyPageMetricNames,
  collectCopyPageMetricsFromAudit
} from '~/src/service/metrics-copy-page.js'
import {
  calcAverages,
  constructPeriodTimeslots,
  convertStringDateOnlyToMillis,
  createFormMap,
  emptyFormMetrics,
  formatDateOnly,
  getMetricCalcType,
  handleAllTimeslots,
  handleDraftSubmissions,
  handleLiveSubmissions,
  recalcFunctionalAreaMetrics,
  setTimeOnDate
} from '~/src/service/metrics-helper.js'
import {
  allowedSigninMetricNames,
  collectSigninMetricsFromAudit
} from '~/src/service/metrics-signin.js'

/**
 * @typedef {object} FilterCriteria
 * @property {string} [searchText] - text to search within a form name
 * @property {string[]} [status] - array of statuses
 * @property {string[]} [org] - arrays of organisations
 * @property {string} [language] - optional language used at the point of submission
 */

/**
 * @typedef {object} FormMetricControl
 * @property {string} type - type of record
 * @property {boolean} locked - true if locked i.e. a container is already running the job
 * @property {Date} jobStart - timestamp for when the job started
 * @property { Date | null } jobEnd - timestamp for when the job ended
 * @property { Date | null } lastSuccessfulRunDate - timestamp for when the last successful run started
 * @property {string} lastRunResult - outcome of last run
 * @property {Date} updatedAt - last updated timestamp
 */

const managerUrl = config.get('managerUrl')
const submissionUrl = config.get('submissionUrl')

export const EARLIEST_REPORT_DATE_AS_STRING = '2025-07-01'
const METRICS_FORM_BATCH_SIZE = 20

/**
 * Determines the last day for which existing timeline metrics must be retained during a regeneration.
 * Submission records are removed over time by a TTL, so metrics up to and including the day of the
 * earliest remaining submission can't be fully regenerated and are kept. That day is retained (rather
 * than recollected) since some of its submissions may already have expired.
 * Returns undefined if all metrics can be regenerated from scratch.
 * @returns {Promise<Date | undefined>}
 */
export async function getLastRetainedMetricsDate() {
  const { body } = await getJsonFromSubmissions(
    new URL(`${submissionUrl}/report/earliest-submission`)
  )
  const { earliestDate } = /** @type {{ earliestDate: string | null }} */ (body)

  if (!earliestDate) {
    return undefined
  }

  const earliestDay = new Date(earliestDate).toISOString().substring(0, 10)

  // The collection job never reports on days before this, so there's nothing to retain
  const earliestDayStart = convertStringDateOnlyToMillis(earliestDay)
  const reportingStart = convertStringDateOnlyToMillis(
    EARLIEST_REPORT_DATE_AS_STRING
  )
  if (earliestDayStart <= reportingStart) {
    return undefined
  }

  // Keep the time-of-day aligned with that used by the collection job
  return setTimeOnDate(earliestDay, new Date())
}

/**
 * Delete metrics records from the database so they can be regenerated (the control record is kept).
 * Timeline metrics up to and including the day of the earliest remaining submission are retained,
 * and the control record is adjusted so the next collection job starts from the following day.
 */
export async function clearMetricsDatabase() {
  const lastRetainedDate = await getLastRetainedMetricsDate()

  logger.info(
    lastRetainedDate
      ? `[metrics] clearing metrics after ${lastRetainedDate.toISOString()}`
      : '[metrics] clearing all metrics'
  )

  const session = client.startSession()
  try {
    await session.withTransaction(async () => {
      await clearMetricsData(session, lastRetainedDate)
    })
  } finally {
    await session.endSession()
  }
}

/**
 * Collect a full set of metrics - both overview and snapshot
 * @param {Date} jobStart
 * @param { Date | null } lastSuccessfulRunDate
 * @param {number} daysPerBatch
 * @param {ClientSession} session
 * @returns {Promise<CollectionJobResult>}
 */
export async function collectMetrics(
  jobStart,
  lastSuccessfulRunDate,
  daysPerBatch,
  session
) {
  // Make a call for each day since last job run
  // (Normally only one day but also handles full historical data population on first run)
  // For full historical catch-up, it runs in batches until we reach 'yesterday' inclusive)
  const yesterday = sub(jobStart, { days: 1 })
  // Reporting start date = last-successful-run + 1, or a fixed time in the past just before events were being stored
  let reportDate = add(
    lastSuccessfulRunDate ??
      setTimeOnDate(EARLIEST_REPORT_DATE_AS_STRING, yesterday),
    { days: 1 }
  )
  const reportEndDate = min([
    add(reportDate, { days: daysPerBatch }),
    yesterday
  ])

  if (formatDateOnly(reportDate) > formatDateOnly(reportEndDate)) {
    return {
      success: false,
      message: 'Skipped',
      endDate: undefined,
      processMoreBatches: false
    }
  }

  logger.info('[metrics] getting overview metrics')
  // Collects (stores) overview metrics and returns a list of language-capable forms
  // for filtering in later steps
  const languageFormIds = await collectManagerOverviewMetrics(session)

  while (formatDateOnly(reportDate) <= formatDateOnly(reportEndDate)) {
    logger.info(
      `[metrics] getting timeline metrics for ${reportDate.toISOString()}`
    )
    // Collect timeline metrics for all languages and Welsh-only (from submissions and audit records)
    await collectRelevantTimelineMetrics(reportDate, languageFormIds, session)

    reportDate = add(reportDate, { days: 1 })
  }

  // Form metrics
  const totals = [
    // All languages
    await recalcFormMetrics(reportEndDate, undefined, session),
    // Welsh-only
    await recalcFormMetrics(reportEndDate, WELSH, session)
  ]

  await updateMetricTotals(reportEndDate, totals, session)

  // Functional areas
  const functionalAreaTotals = [
    await recalcFunctionalAreaMetrics(
      reportEndDate,
      FunctionalAreaType.Signin,
      allowedSigninMetricNames,
      session
    ),
    await recalcFunctionalAreaMetrics(
      reportEndDate,
      FunctionalAreaType.CopyAnswers,
      allowedCopyAnswersMetricNames,
      session
    ),
    await recalcFunctionalAreaMetrics(
      reportEndDate,
      FunctionalAreaType.CopyPage,
      allowedCopyPageMetricNames,
      session
    )
  ]
  await updateFunctionalAreaMetricTotals(
    reportEndDate,
    functionalAreaTotals,
    session
  )

  return {
    success: true,
    message: 'Completed ok',
    // reportDate is actually a day ahead of the last processed date (see while loop above)
    // so the '<=' comparison is correct here.
    processMoreBatches: formatDateOnly(reportDate) <= formatDateOnly(yesterday),
    endDate: reportEndDate
  }
}

/**
 * Collects relevant timeline metrics for the given report date and language-specific forms.
 * @param {Date} reportDate
 * @param {{ draftIds: Set<string>, liveIds: Set<string> }} languageFormIds
 * @param {ClientSession} session
 */
async function collectRelevantTimelineMetrics(
  reportDate,
  languageFormIds,
  session
) {
  // All languages
  await collectTimelineMetrics(submissionUrl, reportDate, undefined, session)
  // Welsh-only
  await collectTimelineMetrics(submissionUrl, reportDate, WELSH, session)

  // All languages
  await collectTimelineMetricsFromAudit(
    reportDate,
    undefined,
    undefined,
    session
  )
  // Welsh-only
  await collectTimelineMetricsFromAudit(
    reportDate,
    WELSH,
    languageFormIds,
    session
  )

  // Functional areas
  await collectSigninMetricsFromAudit(reportDate, session)
  await collectCopyAnswersMetricsFromAudit(reportDate, session)
  await collectCopyPageMetricsFromAudit(reportDate, session)
}

/**
 * Collect overview metrics
 * @param {ClientSession} session
 */
export async function collectManagerOverviewMetrics(session) {
  await deleteFormOverviewMetrics(session)

  const languageCapableForms = {
    draftIds: /** @type {Set<string>} */ (new Set()),
    liveIds: /** @type {Set<string>} */ (new Set())
  }

  // Batch up requests into pages (say 20 forms at a time) to ensure the
  // API calls to forms-manager never take over 1 second to process (over 1 second response triggers an alert)
  let currentPage = 0
  let pageInfo
  do {
    currentPage++
    pageInfo = await processMetricsBatch(
      currentPage,
      METRICS_FORM_BATCH_SIZE,
      session
    )
    pageInfo.data.forEach((row) => {
      if (row.draft?.language) {
        languageCapableForms.draftIds.add(row.draft.formId)
      }
      if (row.live?.language) {
        languageCapableForms.liveIds.add(row.live.formId)
      }
    })
  } while (pageInfo.totalItems > currentPage * METRICS_FORM_BATCH_SIZE)

  return languageCapableForms
}

/**
 * @param {number} page
 * @param {number} perPage
 * @param {ClientSession} session
 */
async function processMetricsBatch(page, perPage, session) {
  const metricsData = await getOverviewMetricsForForms(page, perPage)

  for (const { draft, live } of metricsData.data) {
    if (draft) {
      await saveFormOverviewMetrics(
        draft.formId,
        FormStatus.Draft,
        draft,
        session
      )
    }
    if (live) {
      await saveFormOverviewMetrics(live.formId, FormStatus.Live, live, session)
    }
  }

  return metricsData
}

/**
 * @param {number} page
 * @param {number} perPage
 */
export async function getOverviewMetricsForForms(page, perPage) {
  const requestUrl = new URL(
    `${managerUrl}/report/overview?page=${page}&perPage=${perPage}`
  )

  const { body } = await getJsonFromManager(requestUrl)

  return /** @type {{ data: { draft: FormOverviewMetric | undefined, live: FormOverviewMetric | undefined}[], totalItems: number, filters: FilterOptions }} */ (
    body
  )
}

/**
 * Collect timeline metrics
 * @param {string} baseUrl
 * @param {Date} reportingDate
 * @param { string | undefined } language - optional to restrict records to only that language
 * @param {ClientSession} session
 */
export async function collectTimelineMetrics(
  baseUrl,
  reportingDate,
  language,
  session
) {
  const languageParam = language ? `&language=${language}` : ''
  const { body } = await getJsonFromSubmissions(
    new URL(
      `${baseUrl}/report/timeline?date=${reportingDate.toISOString()}${languageParam}`
    )
  )
  const metricsArray = /** @type {{ timeline: FormTimelineMetric[] }} */ (body)

  for (const metric of metricsArray.timeline) {
    if (language) {
      metric.language = language
    }
    await saveFormTimelineMetrics(metric.formId, metric, session)
  }
}

/**
 * Collect timeline metrics from audit events
 * @param {Date} reportingDate
 * @param { string | undefined } language - optional to restrict records to only that language
 * @param {{ draftIds?: Set<string>, liveIds?: Set<string>} | undefined } languageFormIds - optional list of form ids for restriction
 * @param {ClientSession} session
 */
export async function collectTimelineMetricsFromAudit(
  reportingDate,
  language,
  languageFormIds,
  session
) {
  const languageProp = getLanguageFilter(language)

  // Read 'forms in draft without a live form' so far from previous day
  let numOfFormsNotLive = await getNumberOfFormsInDraft(
    subDays(reportingDate, 1),
    language,
    session
  )

  // Draft created (for the first time)
  const firstCreatedCursor = getAuditRecordsOfType(
    AuditEventMessageType.FORM_CREATED,
    undefined,
    reportingDate,
    languageFormIds?.draftIds,
    session
  )
  for await (const created of firstCreatedCursor) {
    const metric = /** @type {FormTimelineMetric} */ ({
      formStatus: FormStatus.Draft,
      metricName: FormMetricName.NewFormsCreated,
      metricValue: 1,
      createdAt: created.createdAt,
      ...languageProp
    })
    await saveFormTimelineMetrics(created.entityId, metric, session)

    numOfFormsNotLive++
  }

  // Form published + time to publish
  const publishCursor = getAuditRecordsOfType(
    AuditEventMessageType.FORM_LIVE_CREATED_FROM_DRAFT,
    undefined,
    reportingDate,
    languageFormIds?.draftIds,
    session,
    { createdAt: 1 } // Sort earliest first in case the first publish (and subsequent published) occur on the same day
  )
  for await (const publish of publishCursor) {
    // Check if first publish
    const firstPublish =
      !languageFormIds || languageFormIds.liveIds?.has(publish.entityId)
        ? await isFirstPublish(publish.entityId, language, session)
        : undefined
    if (firstPublish) {
      // Time to first publish
      numOfFormsNotLive--

      const metricPublish = /** @type {FormTimelineMetric} */ ({
        formStatus: FormStatus.Live,
        metricName: FormMetricName.FormsFirstPublished,
        metricValue: 1,
        createdAt: publish.createdAt,
        ...languageProp
      })
      await saveFormTimelineMetrics(publish.entityId, metricPublish, session)

      const firstDraft =
        !languageFormIds || languageFormIds.draftIds?.has(publish.entityId)
          ? await getFirstDraft(publish.entityId, language, session)
          : undefined
      if (firstDraft) {
        const metricTimeToPublish = /** @type {FormTimelineMetric} */ ({
          formStatus: FormStatus.Live,
          metricName: FormMetricName.TimeToPublish,
          metricValue: differenceInDays(
            publish.createdAt,
            firstDraft.createdAt
          ),
          createdAt: publish.createdAt,
          ...languageProp
        })
        await saveFormTimelineMetrics(
          publish.entityId,
          metricTimeToPublish,
          session
        )
      }
    } else {
      const metricPublish = /** @type {FormTimelineMetric} */ ({
        formStatus: FormStatus.Live,
        metricName: FormMetricName.FormsRePublished,
        metricValue: 1,
        createdAt: publish.createdAt,
        ...languageProp
      })
      await saveFormTimelineMetrics(publish.entityId, metricPublish, session)
    }
  }

  const draftCount = /** @type {FormTimelineMetric} */ ({
    metricName: FormMetricName.FormsInDraft,
    metricValue: numOfFormsNotLive,
    formStatus: FormStatus.Draft,
    createdAt: reportingDate,
    ...languageProp
  })
  await saveFormTimelineMetrics('n/a', draftCount, session)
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

  const allowedMetricNames = new Set(Object.values(FormMetricName))

  const metricCursor = getFormMetricsCursor(formId, language, session)

  for await (const metric of metricCursor) {
    // FormsInDraft needs special attention since the cursor will return values from 'all' and other languages (e.g. Welsh),
    // therefore the totals must only use the relevant value for the language (or no language)
    // Also skip metrics that aren't form metrics
    if (
      (metric.metricName === FormMetricName.FormsInDraft &&
        language !== metric.language) ||
      !allowedMetricNames.has(metric.metricName)
    ) {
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
 * @import { ClientSession } from 'mongodb'
 * @import { FilterOptions, FormOverviewMetric, FormTimelineMetric, FormTotalsMetric, FunctionalAreaTotalsMetric } from '@defra/forms-model'
 * @import { CollectionJobResult } from '~/src/service/metrics-helper.js'
 */
