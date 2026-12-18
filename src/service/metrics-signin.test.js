import { AuditEventMessageType, SigninMetricName } from '@defra/forms-model'

import { client } from '~/src/mongo.js'
import { getAuditRecordsOfType } from '~/src/repositories/audit-record-repository.js'
import { saveFunctionalAreaTimelineMetrics } from '~/src/repositories/metrics-func-area-repository.js'
import { collectSigninMetricsFromAudit } from '~/src/service/metrics-signin.js'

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
 */
function createAsyncIterator(rows) {
  return {
    [Symbol.asyncIterator]: async function* () {
      for (const row of rows) {
        yield await Promise.resolve(row)
      }
    }
  }
}

describe('metrics-signin', () => {
  const session = /** @type {any} */ ({
    endSession: jest.fn().mockResolvedValue(undefined)
  })

  beforeEach(() => {
    jest.mocked(client.startSession).mockReturnValue(session)
  })

  describe('collectSigninMetricsFromAudit', () => {
    it('saves timeline metrics for each supported identity audit type', async () => {
      const createdAt = new Date('2026-05-01T10:00:00.000Z')
      jest
        .mocked(getAuditRecordsOfType)
        // @ts-expect-error - async iterator mock for a Mongo cursor
        .mockReturnValue(createAsyncIterator([{ createdAt }]))

      await collectSigninMetricsFromAudit(createdAt, session)

      const expectedTypesAndNames = [
        [
          AuditEventMessageType.IDENTITY_REGISTRATION,
          SigninMetricName.Registration
        ],
        [
          AuditEventMessageType.IDENTITY_SIGN_IN_SUCCESSFUL,
          SigninMetricName.SuccessfulAuthentication
        ],
        [
          AuditEventMessageType.IDENTITY_TOO_MANY_OTPS_REQUESTED,
          SigninMetricName.TooManyCodeRequests
        ],
        [
          AuditEventMessageType.IDENTITY_INCORRECT_CODE_ENTERED,
          SigninMetricName.IncorrectCodeEntered
        ],
        [
          AuditEventMessageType.IDENTITY_ACCOUNT_DELETION,
          SigninMetricName.AccountDeletion
        ],
        [
          AuditEventMessageType.IDENTITY_EMAIL_ADDRESS_UPDATED,
          SigninMetricName.EmailAddressUpdate
        ],
        [
          AuditEventMessageType.IDENTITY_PHONE_NUMBER_UPDATED,
          SigninMetricName.PhoneNumberUpdate
        ],
        [
          AuditEventMessageType.IDENTITY_ACCOUNT_RECOVERED,
          SigninMetricName.AccountRecoveryJourney
        ],
        [
          AuditEventMessageType.IDENTITY_RECOVERY_DETAILS_NOT_MATCHED,
          SigninMetricName.AccountRecoveryDetailsNotMatched
        ]
      ]

      expect(getAuditRecordsOfType).toHaveBeenCalledTimes(
        expectedTypesAndNames.length
      )
      for (const [
        index,
        [eventType, metricName]
      ] of expectedTypesAndNames.entries()) {
        expect(getAuditRecordsOfType).toHaveBeenNthCalledWith(
          index + 1,
          eventType,
          undefined,
          createdAt,
          undefined,
          session,
          { createdAt: 1 }
        )
        expect(saveFunctionalAreaTimelineMetrics).toHaveBeenNthCalledWith(
          index + 1,
          { metricName, metricValue: 1, createdAt },
          session
        )
      }
    })
  })
})
