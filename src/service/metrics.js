import { FunctionalAreaType } from '@defra/forms-model'
import { add, min, sub } from 'date-fns'

import { config } from '~/src/config/index.js'
import { WELSH } from '~/src/constants.js'
import { logger } from '~/src/helpers/logging/logger.js'
import { client } from '~/src/mongo.js'
import { clearMetricsData } from '~/src/repositories/metrics-job-repository.js'
import {
  updateFunctionalAreaMetricTotals,
  updateMetricTotals
} from '~/src/repositories/metrics-repository.js'
import { getJsonFromSubmissions } from '~/src/service/metrics-call-wrapper.js'
import {
  collectManagerOverviewMetrics,
  collectTimelineMetrics,
  collectTimelineMetricsFromAudit
} from '~/src/service/metrics-collector.js'
import {
  allowedCopyAnswersMetricNames,
  collectCopyAnswersMetricsFromAudit
} from '~/src/service/metrics-copy-answers.js'
import {
  allowedCopyFormMetricNames,
  collectCopyFormMetricsFromAudit
} from '~/src/service/metrics-copy-form.js'
import {
  allowedCopyPageMetricNames,
  collectCopyPageMetricsFromAudit
} from '~/src/service/metrics-copy-page.js'
import { recalcFunctionalAreaMetrics } from '~/src/service/metrics-functional-area.js'
import {
  convertStringDateOnlyToMillis,
  formatDateOnly,
  setTimeOnDate
} from '~/src/service/metrics-helper.js'
import { recalcFormMetrics } from '~/src/service/metrics-report.js'
import {
  allowedSigninMetricNames,
  collectSigninMetricsFromAudit
} from '~/src/service/metrics-signin.js'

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

const submissionUrl = config.get('submissionUrl')

export const EARLIEST_REPORT_DATE_AS_STRING = '2025-07-01'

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
    ),
    await recalcFunctionalAreaMetrics(
      reportEndDate,
      FunctionalAreaType.CopyForm,
      allowedCopyFormMetricNames,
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
  await collectCopyFormMetricsFromAudit(reportDate, session)
}

/**
 * @import { ClientSession } from 'mongodb'
 * @import { CollectionJobResult } from '~/src/service/metrics-helper.js'
 */
