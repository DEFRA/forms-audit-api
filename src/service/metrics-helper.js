import {
  AuditEventMessageType,
  CopyAnswersMetricName,
  CopyFormMetricName,
  CopyPageMetricName,
  FormMetricName,
  FormMetricType,
  FormStatus
} from '@defra/forms-model'
import { addDays, format, startOfDay, subDays, subYears } from 'date-fns'

import { FOURTEEN_DAYS, SEVEN_DAYS, THIRTY_DAYS } from '~/src/constants.js'

export const CalculationTypes = {
  Accumulation: 'Accumulation',
  AccumulationWithDrilldown: 'AccumulationWithDrilldown',
  Snapshot: 'Snapshot',
  Average: 'Average'
}

export const metricConfig =
  /** @type { Partial<Record<FormMetricName | FunctionalAreaMetricName, { calculationType: string, valueFunc?: (snapshot: any) => number, countPerForm?: boolean, formIdProperty?: string, formStatusProperty?: string }>> } */ ({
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
    },
    [CopyFormMetricName.CopyForm]: {
      calculationType: CalculationTypes.Accumulation,
      countPerForm: true,
      // Count against the form that was copied (and its status), not the new copy
      formIdProperty: 'sourceFormId',
      formStatusProperty: 'sourceStatus'
    }
  })

export const metricDrilldownPeriods = ['last7Days', 'last30Days', 'allTime']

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
export function isSubmission(metric) {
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
 * Gets the id of the form the metric relates to from an audit record. This is
 * 'formId' unless the metric is configured to use another property (e.g. 'copy form'
 * counts against the source form)
 * @param {FormMetricName | FunctionalAreaMetricName} metricName
 * @param {AuditRecordInput} auditRecord
 * @returns { string | undefined }
 */
export function getMetricFormId(metricName, auditRecord) {
  const formIdProperty = metricConfig[metricName]?.formIdProperty ?? 'formId'
  return getAuditDataString(auditRecord, formIdProperty)
}

/**
 * Gets the status of the form the metric relates to from an audit record, for metrics
 * configured with a status property (e.g. 'copy form' uses the status of the source form)
 * @param {FormMetricName | FunctionalAreaMetricName} metricName
 * @param {AuditRecordInput} auditRecord
 * @returns { FormStatus | undefined }
 */
export function getMetricFormStatus(metricName, auditRecord) {
  const formStatusProperty = metricConfig[metricName]?.formStatusProperty
  if (!formStatusProperty) {
    return undefined
  }

  const formStatus = getAuditDataString(auditRecord, formStatusProperty)
  return Object.values(FormStatus).find((status) => status === formStatus)
}

/**
 * @param {AuditRecordInput} auditRecord
 * @param {string} property
 * @returns { string | undefined } the value of the property in the audit record data, if it's a string
 */
function getAuditDataString(auditRecord, property) {
  const data = /** @type { Record<string, unknown> | undefined } */ (
    auditRecord.data
  )
  const value = data?.[property]
  return typeof value === 'string' ? value : undefined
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
 * @import { AuditRecordInput, FormOverviewMetric, FormTimelineMetric, FormTotalsMetric, FunctionalAreaMetricName, FunctionalAreaTimelineMetric, FunctionalAreaTotalsMetric, FunctionalAreaType } from '@defra/forms-model'
 */
