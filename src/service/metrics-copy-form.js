import { AuditEventMessageType, CopyFormMetricName } from '@defra/forms-model'

import { collectFunctionalAreaMetricsFromAuditByType } from '~/src/service/metrics-functional-area.js'

export const allowedCopyFormMetricNames = Object.values(CopyFormMetricName)

/**
 * Collect 'copy form' metrics from audit events
 * @param {Date} reportingDate
 * @param {ClientSession} session
 */
export async function collectCopyFormMetricsFromAudit(reportingDate, session) {
  await collectFunctionalAreaMetricsFromAuditByType(
    AuditEventMessageType.FORM_COPIED,
    CopyFormMetricName.CopyForm,
    reportingDate,
    session,
    undefined
  )
}

/**
 * @import { ClientSession } from 'mongodb'
 */
