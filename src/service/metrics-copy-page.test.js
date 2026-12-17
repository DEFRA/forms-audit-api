import {
  AuditEventMessageType,
  CopyPageMetricName,
  FormDefinitionRequestType
} from '@defra/forms-model'

import { getAuditRecordsOfType } from '~/src/repositories/audit-record-repository.js'
import { saveFunctionalAreaTimelineMetrics } from '~/src/repositories/metrics-func-area-repository.js'
import {
  allowedCopyPageMetricNames,
  collectCopyPageMetricsFromAudit
} from '~/src/service/metrics-copy-page.js'

jest.mock('~/src/repositories/audit-record-repository.js')
jest.mock('~/src/repositories/metrics-repository.js')
jest.mock('~/src/repositories/metrics-func-area-repository.js')
jest.mock('~/src/mongo.js', () => ({
  client: {
    startSession: jest.fn()
  }
}))

/**
 * @param {object[]} rows
 * @returns {FindCursor<WithId<AuditRecordInput>>}
 */
function createAsyncIterator(rows) {
  return /** @type {FindCursor<WithId<AuditRecordInput>>} */ (
    /** @type {unknown} */ ({
      [Symbol.asyncIterator]: async function* () {
        for (const row of rows) {
          yield await Promise.resolve(row)
        }
      }
    })
  )
}

describe('metrics-copy-page', () => {
  const session = /** @type {ClientSession} */ (
    /** @type {unknown} */ ({
      endSession: jest.fn().mockResolvedValue(undefined)
    })
  )

  describe('allowedCopyPageMetricNames', () => {
    it('includes the copy page metric', () => {
      expect(allowedCopyPageMetricNames).toContain(CopyPageMetricName.CopyPage)
    })
  })

  describe('collectCopyPageMetricsFromAudit', () => {
    it('reads form updated audit records for copy page requests only', async () => {
      const reportingDate = new Date('2026-05-01T10:00:00.000Z')
      jest
        .mocked(getAuditRecordsOfType)
        .mockReturnValue(createAsyncIterator([]))

      await collectCopyPageMetricsFromAudit(reportingDate, session)

      expect(getAuditRecordsOfType).toHaveBeenCalledTimes(1)
      expect(getAuditRecordsOfType).toHaveBeenCalledWith(
        AuditEventMessageType.FORM_UPDATED,
        FormDefinitionRequestType.COPY_PAGE,
        reportingDate,
        undefined,
        session,
        { createdAt: 1 }
      )
      expect(saveFunctionalAreaTimelineMetrics).not.toHaveBeenCalled()
    })

    it('saves a copy page timeline metric for each audit record', async () => {
      const firstCopy = new Date('2026-05-01T09:00:00.000Z')
      const secondCopy = new Date('2026-05-01T11:00:00.000Z')
      jest.mocked(getAuditRecordsOfType).mockReturnValue(
        createAsyncIterator([
          { createdAt: firstCopy, data: { formId: 'form-1' } },
          { createdAt: secondCopy, data: { formId: 'form-2' } }
        ])
      )

      await collectCopyPageMetricsFromAudit(
        new Date('2026-05-01T12:00:00.000Z'),
        session
      )

      expect(saveFunctionalAreaTimelineMetrics).toHaveBeenCalledTimes(2)
      expect(saveFunctionalAreaTimelineMetrics).toHaveBeenNthCalledWith(
        1,
        {
          metricName: CopyPageMetricName.CopyPage,
          metricValue: 1,
          createdAt: firstCopy,
          formId: 'form-1'
        },
        session
      )
      expect(saveFunctionalAreaTimelineMetrics).toHaveBeenNthCalledWith(
        2,
        {
          metricName: CopyPageMetricName.CopyPage,
          metricValue: 1,
          createdAt: secondCopy,
          formId: 'form-2'
        },
        session
      )
    })
  })
})

/**
 * @import { ClientSession, FindCursor, WithId } from 'mongodb'
 * @import { AuditRecordInput } from '@defra/forms-model'
 */
