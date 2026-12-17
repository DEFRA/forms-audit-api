import {
  AuditEventMessageType,
  CopyPageMetricName,
  FormDefinitionRequestType
} from '@defra/forms-model'

import { collectFunctionalAreaMetricsFromAuditByType } from '~/src/service/metrics-functional-area.js'

export const allowedCopyPageMetricNames = Object.values(CopyPageMetricName)

/**
 * Collect 'copy page' metrics from audit events
 * @param {Date} reportingDate
 * @param {ClientSession} session
 */
export async function collectCopyPageMetricsFromAudit(reportingDate, session) {
  await collectFunctionalAreaMetricsFromAuditByType(
    AuditEventMessageType.FORM_UPDATED,
    CopyPageMetricName.CopyPage,
    reportingDate,
    session,
    FormDefinitionRequestType.COPY_PAGE
  )
}

/**
 * @import { ClientSession } from 'mongodb'
 */
