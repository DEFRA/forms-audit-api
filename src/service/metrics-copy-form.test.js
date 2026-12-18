import {
  AuditEventMessageType,
  CopyFormMetricName,
  FormStatus
} from '@defra/forms-model'

import { getAuditRecordsOfType } from '~/src/repositories/audit-record-repository.js'
import { saveFunctionalAreaTimelineMetrics } from '~/src/repositories/metrics-func-area-repository.js'
import {
  allowedCopyFormMetricNames,
  collectCopyFormMetricsFromAudit
} from '~/src/service/metrics-copy-form.js'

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

describe('metrics-copy-form', () => {
  const session = /** @type {ClientSession} */ (
    /** @type {unknown} */ ({
      endSession: jest.fn().mockResolvedValue(undefined)
    })
  )

  describe('allowedCopyFormMetricNames', () => {
    it('includes all the copy form metrics', () => {
      expect(allowedCopyFormMetricNames).toEqual(
        expect.arrayContaining([
          CopyFormMetricName.CopyForm,
          CopyFormMetricName.CopyFormTopForm
        ])
      )
    })
  })

  describe('collectCopyFormMetricsFromAudit', () => {
    it('reads form copied audit records without a request type filter', async () => {
      const reportingDate = new Date('2026-05-01T10:00:00.000Z')
      jest
        .mocked(getAuditRecordsOfType)
        .mockReturnValue(createAsyncIterator([]))

      await collectCopyFormMetricsFromAudit(reportingDate, session)

      expect(getAuditRecordsOfType).toHaveBeenCalledTimes(1)
      expect(getAuditRecordsOfType).toHaveBeenCalledWith(
        AuditEventMessageType.FORM_COPIED,
        undefined,
        reportingDate,
        undefined,
        session,
        { createdAt: 1 }
      )
      expect(saveFunctionalAreaTimelineMetrics).not.toHaveBeenCalled()
    })

    it('saves a copy form timeline metric against the source form and its status for each audit record', async () => {
      const firstCopy = new Date('2026-05-01T09:00:00.000Z')
      const secondCopy = new Date('2026-05-01T11:00:00.000Z')
      jest.mocked(getAuditRecordsOfType).mockReturnValue(
        createAsyncIterator([
          {
            createdAt: firstCopy,
            data: {
              formId: 'new-form-1',
              sourceFormId: 'source-form',
              sourceStatus: FormStatus.Live
            }
          },
          {
            createdAt: secondCopy,
            data: {
              formId: 'new-form-2',
              sourceFormId: 'other-source-form',
              sourceStatus: FormStatus.Draft
            }
          }
        ])
      )

      await collectCopyFormMetricsFromAudit(
        new Date('2026-05-01T12:00:00.000Z'),
        session
      )

      expect(saveFunctionalAreaTimelineMetrics).toHaveBeenCalledTimes(2)
      expect(saveFunctionalAreaTimelineMetrics).toHaveBeenNthCalledWith(
        1,
        {
          metricName: CopyFormMetricName.CopyForm,
          metricValue: 1,
          createdAt: firstCopy,
          formId: 'source-form',
          formStatus: FormStatus.Live
        },
        session
      )
      expect(saveFunctionalAreaTimelineMetrics).toHaveBeenNthCalledWith(
        2,
        {
          metricName: CopyFormMetricName.CopyForm,
          metricValue: 1,
          createdAt: secondCopy,
          formId: 'other-source-form',
          formStatus: FormStatus.Draft
        },
        session
      )
    })

    it('saves the metric without a form id when the audit record has no source form', async () => {
      const copiedAt = new Date('2026-05-01T09:00:00.000Z')
      jest
        .mocked(getAuditRecordsOfType)
        .mockReturnValue(
          createAsyncIterator([
            { createdAt: copiedAt, data: { formId: 'new-form-1' } }
          ])
        )

      await collectCopyFormMetricsFromAudit(
        new Date('2026-05-01T12:00:00.000Z'),
        session
      )

      expect(saveFunctionalAreaTimelineMetrics).toHaveBeenCalledWith(
        {
          metricName: CopyFormMetricName.CopyForm,
          metricValue: 1,
          createdAt: copiedAt
        },
        session
      )
    })

    it('saves the metric without a form id when the audit record has no data', async () => {
      const copiedAt = new Date('2026-05-01T09:00:00.000Z')
      jest
        .mocked(getAuditRecordsOfType)
        .mockReturnValue(createAsyncIterator([{ createdAt: copiedAt }]))

      await collectCopyFormMetricsFromAudit(
        new Date('2026-05-01T12:00:00.000Z'),
        session
      )

      expect(saveFunctionalAreaTimelineMetrics).toHaveBeenCalledWith(
        {
          metricName: CopyFormMetricName.CopyForm,
          metricValue: 1,
          createdAt: copiedAt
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
