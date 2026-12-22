import { FormMetricName, FormStatus } from '@defra/forms-model'

import {
  CalculationTypes,
  dateFallsInsideTimeslot,
  isCountedPerForm,
  isSubmission
} from '~/src/service/metrics-helper.js'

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
 * @typedef {Record<string, Partial<Record<FormStatus, number>>>} CountsPerFormStatus
 */

/**
 * @typedef {{ count?: number, details?: FormTimelineMetric[], countsPerForm?: Record<string, number>, countsPerFormStatus?: CountsPerFormStatus }} AccumulationTotal
 */

/**
 * @typedef {Record<string, AccumulationTotal>} AccumulationPeriod
 */

/**
 * Only live submissions contribute to submission totals
 * @param {FormTimelineMetric} metric
 * @returns {boolean}
 */
function isNonLiveSubmission(metric) {
  return (
    metric.metricName === FormMetricName.Submissions &&
    metric.formStatus !== FormStatus.Live
  )
}

/**
 * @param {FormTimelineMetric} metric
 * @param { AccumulationPeriod | undefined } period
 * @param {boolean} [drillDown]
 */
export function updateMetricTotal(metric, period, drillDown) {
  if (!period || isNonLiveSubmission(metric)) {
    return
  }

  const existingTotal = getExistingTotal(period, metric.metricName)

  period[metric.metricName] = {
    count: (existingTotal?.count ?? 0) + metric.metricValue,
    ...getDrilldownDetails(metric, existingTotal, drillDown),
    ...getPerFormCounts(metric, existingTotal)
  }
}

/**
 * @param {AccumulationPeriod} period
 * @param {string} metricName
 * @returns { AccumulationTotal | undefined } the total so far for the metric, if there is one
 */
function getExistingTotal(period, metricName) {
  return metricName in period && 'count' in period[metricName]
    ? period[metricName]
    : undefined
}

/**
 * @param {FormTimelineMetric} metric
 * @param { AccumulationTotal | undefined } existingTotal
 * @param {boolean} [drillDown]
 * @returns { Pick<AccumulationTotal, 'details'> } the drilldown details with the metric added, or nothing if not drilling down
 */
function getDrilldownDetails(metric, existingTotal, drillDown) {
  if (!drillDown) {
    return {}
  }
  return { details: [...(existingTotal?.details ?? []), mapToMinimal(metric)] }
}

/**
 * @param {FormTimelineMetric} metric
 * @param { AccumulationTotal | undefined } existingTotal
 * @returns { Pick<AccumulationTotal, 'countsPerForm' | 'countsPerFormStatus'> } the per-form counts with the metric added, omitting any that don't apply
 */
function getPerFormCounts(metric, existingTotal) {
  const countsPerForm = updateCountsPerForm(
    metric,
    existingTotal?.countsPerForm
  )
  const countsPerFormStatus = updateCountsPerFormStatus(
    metric,
    existingTotal?.countsPerFormStatus
  )

  return {
    ...(countsPerForm ? { countsPerForm } : {}),
    ...(countsPerFormStatus ? { countsPerFormStatus } : {})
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
 * Adds the metric value to the per-form counts split by form status, for metrics counted per form
 * that carry a status (e.g. 'copy form', where it's the status of the source form)
 * @param {FormTimelineMetric} metric
 * @param { CountsPerFormStatus | undefined } countsPerFormStatus - existing counts, updated in place
 * @returns { CountsPerFormStatus | undefined } the updated counts, or undefined if the metric has no form status
 */
function updateCountsPerFormStatus(metric, countsPerFormStatus) {
  const { formId, formStatus } =
    /** @type {{ formId?: string, formStatus?: FormStatus }} */ (metric)
  if (!isCountedPerForm(metric.metricName) || !formId || !formStatus) {
    return countsPerFormStatus
  }

  const counts = countsPerFormStatus ?? {}
  const formCounts = counts[formId] ?? {}
  formCounts[formStatus] = (formCounts[formStatus] ?? 0) + metric.metricValue
  counts[formId] = formCounts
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
 * @import { WithId } from 'mongodb'
 * @import { FormTimelineMetric, FormTotalsMetric, FunctionalAreaTotalsMetric } from '@defra/forms-model'
 */
