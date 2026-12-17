import {
  AuditEventMessageType,
  CopyAnswersMetricName,
  CopyPageMetricName,
  FormMetricName,
  FormMetricType,
  FormStatus,
  FunctionalAreaType
} from '@defra/forms-model'
import { addDays, format, startOfDay, subDays, subYears } from 'date-fns'

import { FOURTEEN_DAYS, SEVEN_DAYS, THIRTY_DAYS } from '~/src/constants.js'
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

export const CalculationTypes = {
  Accumulation: 'Accumulation',
  AccumulationWithDrilldown: 'AccumulationWithDrilldown',
  Snapshot: 'Snapshot',
  Average: 'Average'
}

export const metricConfig =
  /** @type { Partial<Record<FormMetricName | FunctionalAreaMetricName, { calculationType: string, valueFunc?: (snapshot: any) => number, countPerForm?: boolean }>> } */ ({
    [FormMetricName.NewFormsCreated]: {
      calculationType: CalculationTypes.AccumulationWithDrilldown
    },
    [FormMetricName.FormsFirstPublished]: {
      calculationType: CalculationTypes.AccumulationWithDrilldown
    },
    [FormMetricName.FormsRePublished]: {
      calculationType: CalculationTypes.AccumulationWithDrilldown
    },
    [FormMetricName.Submissions]: {
      calculationType: CalculationTypes.AccumulationWithDrilldown
    },
    [FormMetricName.FormsInDraft]: {
      calculationType: CalculationTypes.Snapshot
    },
    [FormMetricName.TimeToPublish]: {
      calculationType: CalculationTypes.Average
    },
    [CopyAnswersMetricName.CopyAnswersForm]: {
      calculationType: CalculationTypes.Snapshot,
      valueFunc: (snapshot) =>
        snapshot.type === AuditEventMessageType.FORM_OPTION_UPDATED
          ? snapshot.data.changes.new.allowCopy
            ? 1
            : 0
          : -1
    },
    [CopyPageMetricName.CopyPage]: {
      calculationType: CalculationTypes.Accumulation,
      countPerForm: true
    }
  })

export const metricDrilldownPeriods = ['last7Days', 'last30Days', 'allTime']

/**
 * @typedef {object} FormCount
 * @property {string} formId - the form id
 * @property {string} [formName] - the form name, if known
 * @property {number} count - the metric count for the form
 */

/**
 * @typedef {object} FormCountListsByPeriod
 * @property {FormCount[]} last7Days - forms and counts in the last 7 days
 * @property {FormCount[]} last30Days - forms and counts in the last 30 days
 * @property {FormCount[]} allTime - forms and counts for all time
 */

/**
 * @typedef {object} CollectionJobResult
 * @property {boolean} success - true if job was successful
 * @property {string} message - success message or error message
 * @property { Date | undefined } endDate - end date
 * @property {boolean} processMoreBatches - true if more batches need processing
 */

/**
 * @param {Date} date
 */
export function formatDateOnly(date) {
  return format(date, 'yyyy-MM-dd')
}

/**
 * @param {string} inDateStr
 * @param {Date} inTime
 */
export function setTimeOnDate(inDateStr, inTime) {
  return new Date(`${inDateStr}T${format(inTime, 'HH:mm:ss')}.000Z`)
}

/**
 * Converts a date string in the format YYYY-mm-dd to a timestamp for the start of the day in milliseconds.
 * @param {string} inDateStr - in format YYYY-mm-dd
 * @returns {number} timestamp for the start of the day in UTC
 */
export function convertStringDateOnlyToMillis(inDateStr) {
  return new Date(`${inDateStr}T00:00:00.000Z`).getTime()
}

/**
 * @param {Date} date
 * @param {Date} startOfRange
 * @param {Date} endOfRange
 */
export function dateFallsInsideTimeslot(date, startOfRange, endOfRange) {
  return date >= startOfRange && date < endOfRange
}

/**
 * @param {FormTimelineMetric} metric
 */
export function isDraftSubmission(metric) {
  return isSubmission(metric) && metric.formStatus === FormStatus.Draft
}

/**
 * @param {FormTimelineMetric} metric
 */
export function isLiveSubmission(metric) {
  return isSubmission(metric) && metric.formStatus === FormStatus.Live
}

/**
 * @param {FormTimelineMetric | FunctionalAreaTimelineMetric} metric
 */
function isSubmission(metric) {
  return (
    metric.metricName === FormMetricName.Submissions ||
    metric.metricName === CopyAnswersMetricName.CopyAnswersSubmission
  )
}

/**
 * @param {FormMetricName | FunctionalAreaMetricName} metricName
 */
export function getMetricCalcType(metricName) {
  const config = metricConfig[metricName]
  return config?.calculationType ?? CalculationTypes.Accumulation
}

/**
 * @param {FormMetricName | FunctionalAreaMetricName} metricName
 */
export function getMetricValueFunc(metricName) {
  const config = metricConfig[metricName]
  return config?.valueFunc ?? (() => 1)
}

/**
 * Whether the metric should also be counted per form (e.g. 'copy page')
 * @param {FormMetricName | FunctionalAreaMetricName} metricName
 * @returns {boolean}
 */
export function isCountedPerForm(metricName) {
  return metricConfig[metricName]?.countPerForm ?? false
}

/**
 * @param {Record<string, number> | undefined} metricValues
 */
export function createFormMap(metricValues) {
  const formMap = new Map()
  for (const [formId, count] of Object.entries(metricValues ?? {})) {
    formMap.set(formId, count)
  }
  return formMap
}

/**
 * @param {FormTimelineMetric} metric
 * @param { Record<string, { count?: number }> | undefined } period
 * @param {string} calculationType
 * @param {boolean} [saveDrilldown]
 */
export function handleMetricValue(
  metric,
  period,
  calculationType,
  saveDrilldown
) {
  switch (calculationType) {
    case CalculationTypes.AccumulationWithDrilldown:
      updateMetricTotal(metric, period, saveDrilldown)
      break
    case CalculationTypes.Accumulation:
      updateMetricTotal(metric, period)
      break
    case CalculationTypes.Snapshot:
      setMetricTotal(metric, period)
      break
    case CalculationTypes.Average:
      updateMetricAverage(metric, period)
      break
    default:
      throw new Error(`Unsupported calculation type: ${calculationType}`)
  }
}

/**
 * @param {FormTimelineMetric} metric
 * @param {Record<string, { count?: number }> | undefined} period
 * @param {string} metricCalcType
 * @param {Date} createdAt
 * @param {Date} startOfSlot - inclusive
 * @param {Date} endOfSlot - exclusive
 * @param {boolean} [saveDrilldown]
 */
export function handleTimeslot(
  metric,
  period,
  metricCalcType,
  createdAt,
  startOfSlot,
  endOfSlot,
  saveDrilldown
) {
  if (dateFallsInsideTimeslot(createdAt, startOfSlot, endOfSlot)) {
    handleMetricValue(metric, period, metricCalcType, saveDrilldown)
  }
}

/**
 * @param {FormTimelineMetric} metric
 * @param { Record<string, { count?: number, details?: FormTimelineMetric[], countsPerForm?: Record<string, number> }> | undefined } period
 * @param {boolean} [drillDown]
 */
export function updateMetricTotal(metric, period, drillDown) {
  const metricName = metric.metricName
  if (
    !period ||
    (metric.metricName === FormMetricName.Submissions &&
      metric.formStatus !== FormStatus.Live)
  ) {
    return
  }

  const existingMetric =
    metricName in period && 'count' in period[metricName]
      ? period[metricName]
      : undefined
  const details = drillDown
    ? [...(existingMetric?.details ?? []), mapToMinimal(metric)]
    : undefined
  const countsPerForm = updateCountsPerForm(
    metric,
    existingMetric?.countsPerForm
  )

  period[metricName] = {
    count: (existingMetric?.count ?? 0) + metric.metricValue,
    ...(drillDown ? { details } : {}),
    ...(countsPerForm ? { countsPerForm } : {})
  }
}

/**
 * Adds the metric value to the per-form counts, for metrics configured to be counted per form (e.g. 'copy page')
 * @param {FormTimelineMetric} metric
 * @param { Record<string, number> | undefined } countsPerForm - existing counts per form, updated in place
 * @returns { Record<string, number> | undefined } the updated counts, or undefined if the metric is not counted per form
 */
function updateCountsPerForm(metric, countsPerForm) {
  if (!isCountedPerForm(metric.metricName) || !metric.formId) {
    return countsPerForm
  }

  const counts = countsPerForm ?? {}
  counts[metric.formId] = (counts[metric.formId] ?? 0) + metric.metricValue
  return counts
}

/**
 * Remove unwanted properties (reduces the overall document size)
 * @param {FormTimelineMetric} detail
 */
function mapToMinimal(detail) {
  return /** @type {FormTimelineMetric} */ ({
    formId: detail.formId,
    metricValue: detail.metricValue,
    createdAt: detail.createdAt
  })
}

/**
 * @param {FormTimelineMetric} metric
 * @param { Record<string, { count?: number }> | undefined } period
 */
export function setMetricTotal(metric, period) {
  if (!period) {
    return
  }
  const metricName = metric.metricName
  period[metricName] = { count: metric.metricValue }
}

/**
 * @param {FormTimelineMetric} metric
 * @param { Record<string, { count?: number, avgTotal?: number, avgCount?: number }> | undefined } period
 */
export function updateMetricAverage(metric, period) {
  const metricName = metric.metricName
  if (!period) {
    return
  }
  if (
    metricName in period &&
    'avgTotal' in period[metricName] &&
    'avgCount' in period[metricName]
  ) {
    const metricAverage = period[metricName]
    metricAverage.avgTotal = (metricAverage.avgTotal ?? 0) + metric.metricValue
    metricAverage.avgCount = (metricAverage.avgCount ?? 0) + 1
  } else {
    period[metricName] = { avgTotal: metric.metricValue, avgCount: 1 }
  }
}

/**
 * @param {FormTimelineMetric} metric
 * @param {Map<string, number>} map
 */
export function handleLiveSubmissions(metric, map) {
  handleSubmission(metric, map, FormStatus.Live)
}

/**
 * @param {FormTimelineMetric} metric
 * @param {Map<string, number>} map
 */
export function handleDraftSubmissions(metric, map) {
  handleSubmission(metric, map, FormStatus.Draft)
}

/**
 * @param {FormTimelineMetric} metric
 * @param {Map<string, number>} map
 * @param {FormStatus} formStatus
 */
function handleSubmission(metric, map, formStatus) {
  if (metric.formStatus === formStatus && isSubmission(metric)) {
    map.set(metric.formId, (map.get(metric.formId) ?? 0) + metric.metricValue)
  }
}

/**
 * Constructs an object containing various period timeslots based on the reporting date.
 * @param {Date} reportingDate
 */
export function constructPeriodTimeslots(reportingDate) {
  const reportEnd = addDays(startOfDay(reportingDate), 1)

  return {
    reportEnd,
    sevenDaysAgo: subDays(reportEnd, SEVEN_DAYS),
    fourteenDaysAgo: subDays(reportEnd, FOURTEEN_DAYS),
    thirtyDaysAgo: subDays(reportEnd, THIRTY_DAYS),
    sixtyDaysAgo: subDays(reportEnd, 60),
    oneYearAgo: subYears(reportEnd, 1),
    twoYearsAgo: subYears(reportEnd, 2)
  }
}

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
    const metric = /** @type {FunctionalAreaTimelineMetric} */ ({
      metricName,
      metricValue: 1,
      createdAt: created.createdAt,
      ...(created.data && 'formId' in created.data
        ? { formId: created.data.formId }
        : {})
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

/** @type {Record<FunctionalAreaType, string>} */
const FunctionalAreaFeatureMap = {
  [FunctionalAreaType.Signin]: 'no-metric-required',
  [FunctionalAreaType.CopyAnswers]: 'Copy answers',
  [FunctionalAreaType.CopyPage]: 'Copy page'
}

/**
 * Generates a report based on the stored metrics for sign-in activities
 * @param {FunctionalAreaType} area - The functional area sub-type for which to generate the report
 */
export async function generateFunctionalAreaReport(area) {
  const session = client.startSession()

  const featureText = FunctionalAreaFeatureMap[area]

  try {
    // Get summary tiles
    const totals =
      (await getFunctionalAreaMetricTotals(area, session)) ??
      emptyFunctionalAreaMetrics(area).totals

    const overview = await getAllOverviewMetrics({}, session).toArray()

    const formsInFunctionalArea = overview.filter((form) =>
      Object.keys(form.featureMetrics.features).includes(featureText)
    )

    // Apply extra columns: submissionsCount
    const overviewFull = applySubmissionCountsForFunctionalArea({
      overview: formsInFunctionalArea,
      totals
    })

    // Per-form counts (for metrics like 'copy page' that aren't linked to a submission)
    if (area === FunctionalAreaType.CopyPage) {
      return {
        totals,
        overview: overviewFull,
        formCounts: applyFormCountsForFunctionalArea(
          totals,
          CopyPageMetricName.CopyPage,
          overview
        )
      }
    }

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
 * Converts the stored per-form counts of a metric into lists of forms and counts for each period,
 * ordered by highest count first
 * @param {FunctionalAreaTotalsMetric} totals
 * @param {FunctionalAreaMetricName} metricName - the metric counted per form
 * @param {FormOverviewMetric[]} overview - used to look up form names
 * @returns {FormCountListsByPeriod}
 */
export function applyFormCountsForFunctionalArea(totals, metricName, overview) {
  /** @type {Map<string, string>} */
  const formNames = new Map()
  for (const form of overview) {
    const name = form.summaryMetrics.name
    if (typeof name === 'string' && !formNames.has(form.formId)) {
      formNames.set(form.formId, name)
    }
  }

  /**
   * A period may not contain the metric at all (e.g. no events in that period)
   * @param {Record<FunctionalAreaMetricName, FunctionalAreaTotalMetric> | undefined} period
   * @returns {Record<string, number> | undefined}
   */
  const countsFor = (period) =>
    period && metricName in period
      ? period[metricName].countsPerForm
      : undefined

  /**
   * @param {Record<string, number> | undefined} counts
   * @returns {FormCount[]}
   */
  const toList = (counts) =>
    Object.entries(counts ?? {})
      .map(([formId, count]) => ({
        formId,
        formName: formNames.get(formId),
        count
      }))
      .sort((a, b) => b.count - a.count)

  return {
    last7Days: toList(countsFor(totals.last7Days)),
    last30Days: toList(countsFor(totals.last30Days)),
    allTime: toList(countsFor(totals.allTime))
  }
}

/**
 * Handles all timeslots for a given metric and totals, applying the appropriate calculations for each timeslot.
 * @param {WithId<FormTimelineMetric>} metric
 * @param {FormTotalsMetric | FunctionalAreaTotalsMetric} totals
 * @param {string} metricCalcType
 * @param {Date} createdAt
 * @param {Record<string, Date>} timeslots
 */
export function handleAllTimeslots(
  metric,
  totals,
  metricCalcType,
  createdAt,
  timeslots
) {
  /** @type {Array<[Record<string, { count?: number }> | undefined, Date, Date, boolean?]>} */
  const periods = [
    [totals.last7Days, timeslots.sevenDaysAgo, timeslots.reportEnd, true],
    [totals.prev7Days, timeslots.fourteenDaysAgo, timeslots.sevenDaysAgo],
    [totals.last30Days, timeslots.thirtyDaysAgo, timeslots.reportEnd, true],
    [totals.prev30Days, timeslots.sixtyDaysAgo, timeslots.thirtyDaysAgo],
    [totals.lastYear, timeslots.oneYearAgo, timeslots.reportEnd],
    [totals.prevYear, timeslots.twoYearsAgo, timeslots.oneYearAgo]
  ]

  for (const [period, start, end, saveDrilldown] of periods) {
    handleTimeslot(
      metric,
      period,
      metricCalcType,
      createdAt,
      start,
      end,
      saveDrilldown
    )
  }

  // All time
  handleMetricValue(metric, totals.allTime, metricCalcType, true)
}

/**
 * @param {string} metricPropertyName
 * @param {any} totals
 * @param {string} periodName
 * @param {string} metricName
 * @param {any} totalsCopy
 */
function calcAverage(
  metricPropertyName,
  totals,
  periodName,
  metricName,
  totalsCopy
) {
  if (metricPropertyName === 'avgTotal') {
    const total = totals[periodName][metricName].avgTotal
    const count = totals[periodName][metricName].avgCount
    totalsCopy[periodName][metricName].count = total / count
    delete totalsCopy[periodName][metricName].avgTotal
    delete totalsCopy[periodName][metricName].avgCount
  }
}

/**
 * @param {any} totals
 */
export function calcAverages(totals) {
  const totalsCopy = {
    ...totals
  }
  for (const periodName of Object.keys(totals)) {
    for (const metricName of Object.keys(totals[periodName])) {
      for (const metricPropertyName of Object.keys(
        totals[periodName][metricName]
      )) {
        calcAverage(
          metricPropertyName,
          totals,
          periodName,
          metricName,
          totalsCopy
        )
      }
    }
  }
  return totalsCopy
}

/**
 * @returns {{ totals: FormTotalsMetric, overview: FormOverviewMetric[] }}
 */
export function emptyFormMetrics() {
  const now = new Date()
  return {
    overview: [],
    totals: {
      type: FormMetricType.TotalsMetric,
      updatedAt: now,
      earliestDate: now
    }
  }
}

/**
 * @param {FunctionalAreaType} area The functional area for which to create empty metrics
 * @returns {{ totals: FunctionalAreaTotalsMetric }}
 */
export function emptyFunctionalAreaMetrics(area) {
  const now = new Date()
  return {
    totals: {
      type: FormMetricType.FunctionalAreaTotalsMetric,
      area,
      updatedAt: now,
      earliestDate: now
    }
  }
}

/**
 * @import { ClientSession, FindCursor, WithId } from 'mongodb'
 * @import { AuditRecordInput, FormDefinitionRequestType, FormOverviewMetric, FormTimelineMetric, FormTotalsMetric, FunctionalAreaMetricName, FunctionalAreaTimelineMetric, FunctionalAreaTotalMetric, FunctionalAreaTotalsMetric } from '@defra/forms-model'
 */
