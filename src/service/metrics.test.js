import { FormMetricName, FormMetricType, FormStatus } from '@defra/forms-model'
import { startOfDay, sub } from 'date-fns'
import { ObjectId } from 'mongodb'

import { getJson } from '~/src/lib/fetch.js'
import { client } from '~/src/mongo.js'
import { getAuditRecordsOfType } from '~/src/repositories/audit-record-repository.js'
import {
  clearMetricsData,
  grabLock,
  releaseLock
} from '~/src/repositories/metrics-job-repository.js'
import {
  getFirstDraft,
  isFirstPublish
} from '~/src/repositories/metrics-repository-helper.js'
import {
  getAllOverviewMetrics,
  getAllTimelineMetrics,
  getDrilldownRecords,
  getFormTimelineMetricsCursor,
  getMetricTotals,
  getNumberOfFormsInDraft,
  saveFormOverviewMetrics,
  saveFormTimelineMetrics
} from '~/src/repositories/metrics-repository.js'
import {
  collectManagerOverviewMetrics,
  collectTimelineMetrics,
  collectTimelineMetricsFromAudit,
  getOverviewMetricsForForms
} from '~/src/service/metrics-collector.js'
import { runMetricsCollectionJob } from '~/src/service/metrics-job.js'
import {
  applyExtraColumns,
  generateDrilldownReport,
  generateReport,
  generateReportForForm,
  recalcFormMetrics
} from '~/src/service/metrics-report.js'
import {
  setMetricTotal,
  updateMetricAverage,
  updateMetricTotal
} from '~/src/service/metrics-totals.js'
import { clearMetricsDatabase, collectMetrics } from '~/src/service/metrics.js'

jest.mock('~/src/lib/fetch.js')
jest.mock('~/src/repositories/metrics-repository.js')
jest.mock('~/src/repositories/metrics-job-repository.js')
jest.mock('~/src/repositories/metrics-repository.js')
jest.mock('~/src/repositories/metrics-func-area-repository.js')
jest.mock('~/src/repositories/metrics-repository-helper.js')
jest.mock('~/src/repositories/audit-record-repository.js')

jest.mock('~/src/mongo.js', () => ({
  client: {
    startSession: jest.fn()
  },
  db: {},
  METRICS_COLLECTION_NAME: 'metrics'
}))

/**
 * @template {{ createdAt: Date }} T
 * @param {T[]} metricRows
 */
function createAsyncIterator(metricRows) {
  const rows = [...metricRows]
  return {
    /** @param {{ createdAt: 1 | -1 }} order */
    sort(order) {
      rows.sort(
        (left, right) =>
          (left.createdAt.getTime() - right.createdAt.getTime()) *
          order.createdAt
      )
      return this
    },
    [Symbol.asyncIterator]: function* () {
      for (const metric of rows) {
        yield metric
      }
    }
  }
}

describe('mock metric cursor', () => {
  it('sorts by creation time in either direction without changing the input', async () => {
    const later = { createdAt: new Date('2026-05-10T12:00:00Z') }
    const earlier = { createdAt: new Date('2026-05-01T12:00:00Z') }
    const rows = [later, earlier]
    const cursor = createAsyncIterator(rows)
    const ascending = []
    const descending = []

    for await (const row of cursor.sort({ createdAt: 1 })) {
      ascending.push(row)
    }
    for await (const row of cursor.sort({ createdAt: -1 })) {
      descending.push(row)
    }

    expect(ascending).toEqual([earlier, later])
    expect(descending).toEqual([later, earlier])
    expect(rows).toEqual([later, earlier])
  })
})

/**
 * @param {{ all: AuditRecordInput[], welsh: AuditRecordInput[] }} formRows
 */
function createIterators(formRows) {
  return {
    all: createAsyncIterator(formRows.all),
    welsh: createAsyncIterator(formRows.welsh)
  }
}

/**
 * @param {FormMetricName} metricName
 * @param {FormStatus} formStatus
 * @param {string} dateStr
 * @param {number} metricValue
 * @param {string} [formId]
 */
function createTimelineMetric(
  metricName,
  formStatus,
  dateStr,
  metricValue,
  formId
) {
  /** @type {FormTimelineMetric} */
  return {
    type: FormMetricType.TimelineMetric,
    formId,
    formStatus,
    metricName,
    createdAt: new Date(dateStr),
    metricValue
  }
}

const FIRST_CREATED_FORMS = {
  all: /** @type {AuditRecordInput[]} */ ([
    {
      type: 'FORM_CREATED',
      entityId: 'form-id-1a',
      createdAt: new Date('2026-03-30')
    },
    {
      type: 'FORM_CREATED',
      entityId: 'form-id-welsh',
      createdAt: new Date('2026-04-01')
    }
  ]),
  welsh: /** @type {AuditRecordInput[]} */ ([
    {
      type: 'FORM_CREATED',
      entityId: 'form-id-2a',
      createdAt: new Date('2026-04-02')
    }
  ])
}

const FIRST_CREATED_ITERATORS = createIterators(FIRST_CREATED_FORMS)

const DRAFT_CREATED_FROM_LIVE_FORMS = {
  all: /** @type {AuditRecordInput[]} */ ([
    {
      type: 'FORM_CREATED',
      entityId: 'form-id-1a',
      createdAt: new Date('2026-03-30')
    },
    {
      type: 'FORM_CREATED',
      entityId: 'form-id-welsh',
      createdAt: new Date('2026-04-01')
    }
  ]),
  welsh: /** @type {AuditRecordInput[]} */ ([
    {
      type: 'FORM_CREATED',
      entityId: 'form-id-welsh',
      createdAt: new Date('2026-04-01')
    }
  ])
}

const DRAFT_CREATED_FROM_LIVE_ITERATORS = createIterators(
  DRAFT_CREATED_FROM_LIVE_FORMS
)

const FIRST_PUBLISHED_FORMS = {
  all: /** @type {AuditRecordInput[]} */ ([
    {
      type: 'FORM_LIVE_CREATED_FROM_DRAFT',
      entityId: 'form-id-1a',
      createdAt: new Date('2026-04-08')
    },
    {
      type: 'FORM_LIVE_CREATED_FROM_DRAFT',
      entityId: 'form-id-welsh',
      createdAt: new Date('2026-04-14')
    }
  ]),
  welsh: /** @type {AuditRecordInput[]} */ ([
    {
      type: 'FORM_LIVE_CREATED_FROM_DRAFT',
      entityId: 'form-id-welsh',
      createdAt: new Date('2026-04-14')
    }
  ])
}

const FIRST_PUBLISHED_ITERATORS = createIterators(FIRST_PUBLISHED_FORMS)

const REPUBLISHED_FORMS = {
  all: /** @type {AuditRecordInput[]} */ ([
    {
      type: 'FORM_LIVE_CREATED_FROM_DRAFT',
      entityId: 'form-id-1a',
      createdAt: new Date('2026-04-14')
    },
    {
      type: 'FORM_LIVE_CREATED_FROM_DRAFT',
      entityId: 'form-id-welsh',
      createdAt: new Date('2026-04-18')
    },
    {
      type: 'FORM_LIVE_CREATED_FROM_DRAFT',
      entityId: 'form-id-welsh',
      createdAt: new Date('2026-04-19')
    }
  ]),
  welsh: /** @type {AuditRecordInput[]} */ ([
    {
      type: 'FORM_LIVE_CREATED_FROM_DRAFT',
      entityId: 'form-id-welsh',
      createdAt: new Date('2026-04-18')
    },
    {
      type: 'FORM_LIVE_CREATED_FROM_DRAFT',
      entityId: 'form-id-welsh',
      createdAt: new Date('2026-04-19')
    }
  ])
}

const REPUBLISHED_ITERATORS = createIterators(REPUBLISHED_FORMS)

describe('runMetricsCollectionJob', () => {
  /** @type {any} */
  const mockSession = {
    withTransaction: jest.fn(),
    endSession: jest.fn()
  }
  const now = new Date()

  beforeEach(() => {
    jest.clearAllMocks()
    jest.useFakeTimers().setSystemTime(now)

    mockSession.withTransaction = jest
      .fn()
      .mockImplementation(
        async (/** @type {() => Promise<any>} */ callback) => {
          return await callback()
        }
      )
    mockSession.endSession = jest.fn().mockResolvedValue(undefined)
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('should ignore when job already locked', async () => {
    jest.mocked(grabLock).mockResolvedValueOnce({
      lockSuccess: false,
      lastSuccessfulRun: null
    })

    const mockNewSession = /** @type {any} */ ({
      withTransaction: jest.fn().mockImplementation(async (callback) => {
        return await callback()
      }),
      endSession: jest.fn().mockResolvedValue(undefined)
    })
    jest.mocked(client.startSession).mockReturnValue(mockNewSession)

    await runMetricsCollectionJob()
    expect(getJson).not.toHaveBeenCalled()
  })

  it('should run job when able to lock', async () => {
    const threeDaysAgo = startOfDay(sub(now, { days: 3 }))
    const twoDaysAgo = startOfDay(sub(now, { days: 2 }))
    jest.mocked(grabLock).mockResolvedValueOnce({
      lockSuccess: true,
      lastSuccessfulRun: threeDaysAgo
    })

    const mockNewSession = /** @type {any} */ ({
      withTransaction: jest.fn().mockImplementation(async (callback) => {
        return await callback()
      }),
      endSession: jest.fn().mockResolvedValue(undefined)
    })
    jest.mocked(client.startSession).mockReturnValue(mockNewSession)
    jest
      .mocked(getJson)
      .mockResolvedValueOnce({
        response: {},
        body: { data: [] }
      })
      .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })
      .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })

    const timelineMetrics = /** @type {FormTimelineMetric[]} */ ([])
    const mockAsyncIterator = createAsyncIterator(timelineMetrics)

    // @ts-expect-error - resolves to an async iterator like FindCursor<FormSubmissionDocument>
    jest.mocked(getAllTimelineMetrics).mockReturnValueOnce(mockAsyncIterator)

    await runMetricsCollectionJob()
    expect(getJson).toHaveBeenCalledTimes(3)
    expect(getJson).toHaveBeenNthCalledWith(
      1,
      new URL('http://localhost:3001/report/overview?page=1&perPage=20'),
      {}
    )
    expect(getJson).toHaveBeenNthCalledWith(
      2,
      new URL(
        'http://localhost:3002/report/timeline?date=' + twoDaysAgo.toISOString()
      ),
      {}
    )
    expect(getJson).toHaveBeenNthCalledWith(
      3,
      new URL(
        'http://localhost:3002/report/timeline?date=' +
          twoDaysAgo.toISOString() +
          '&language=cy'
      ),
      {}
    )
  })

  it('should log error if job fails', async () => {
    const threeDaysAgo = startOfDay(sub(now, { days: 3 }))
    jest.mocked(grabLock).mockResolvedValueOnce({
      lockSuccess: true,
      lastSuccessfulRun: threeDaysAgo
    })
    jest.mocked(getJson).mockImplementationOnce(() => {
      throw new Error('API JSON error')
    })

    const mockNewSession = /** @type {any} */ ({
      withTransaction: jest.fn().mockImplementation(async (callback) => {
        return await callback()
      }),
      endSession: jest.fn().mockResolvedValue(undefined)
    })
    jest.mocked(client.startSession).mockReturnValue(mockNewSession)

    await runMetricsCollectionJob()

    expect(releaseLock).toHaveBeenCalledWith(
      {
        success: false,
        message: 'API JSON error',
        endDate: undefined,
        processMoreBatches: false
      },
      expect.anything()
    )
  })

  describe('collectManagerOverviewMetrics', () => {
    it('should save each metric as one batch when batch is less than 20 in size', async () => {
      jest.mocked(getJson).mockResolvedValueOnce({
        response: {},
        body: {
          data: [
            {
              draft: [{ draftProperty: 123 }],
              live: [{ liveProperty: 123 }]
            }
          ],
          totalItems: 2
        }
      })

      await collectManagerOverviewMetrics(mockSession)
      expect(saveFormOverviewMetrics).toHaveBeenCalledTimes(2)
    })

    it('should save each metric and add to language capable forms (if form has language set)', async () => {
      jest.mocked(getJson).mockResolvedValueOnce({
        response: {},
        body: {
          data: [
            {
              draft: {
                draftProperty: 123,
                language: 'cy',
                formId: 'form-1-welsh'
              },
              live: {
                liveProperty: 123,
                language: 'cy',
                formId: 'form-1-welsh'
              }
            },
            {
              draft: {
                draftProperty: 123,
                language: 'cy',
                formId: 'form-2-welsh'
              },
              live: {}
            }
          ],
          totalItems: 2
        }
      })

      const res = await collectManagerOverviewMetrics(mockSession)
      expect(Array.from(res.draftIds)).toEqual(['form-1-welsh', 'form-2-welsh'])
      expect(Array.from(res.liveIds)).toEqual(['form-1-welsh'])
    })

    it('should save each metric as multiple batches when more than 20 in size', async () => {
      const mockDataPage1 = []
      for (let i = 0; i < 20; i++) {
        mockDataPage1.push({ draft: { draftProperty: 123 } })
      }
      // @ts-expect-error - partial mock of data
      mockDataPage1[3].live = { liveProperty: 123 }

      const mockDataPage2 = []
      for (let i = 0; i < 5; i++) {
        mockDataPage2.push({ draft: { draftProperty: 123 } })
      }
      // @ts-expect-error - partial mock of data
      mockDataPage2[1].live = { liveProperty: 123 }

      jest
        .mocked(getJson)
        .mockResolvedValueOnce({
          response: {},
          body: {
            data: mockDataPage1,
            totalItems: 25
          }
        })
        .mockResolvedValueOnce({
          response: {},
          body: {
            data: mockDataPage2,
            totalItems: 25
          }
        })

      await collectManagerOverviewMetrics(mockSession)
      expect(saveFormOverviewMetrics).toHaveBeenCalledTimes(27)
    })
  })

  describe('collectTimelineMetrics', () => {
    it('should save each metric', async () => {
      jest.mocked(getJson).mockResolvedValueOnce({
        response: {},
        body: {
          timeline: [{ timelineProperty1: 123 }, { timelineProperty2: 456 }]
        }
      })

      await collectTimelineMetrics(
        'http://localhost/base-url',
        new Date(),
        undefined,
        mockSession
      )
      expect(saveFormTimelineMetrics).toHaveBeenCalledTimes(2)
    })
  })

  describe('updateMetricTotal', () => {
    /** @type {FormTimelineMetric} */
    const metric = {
      type: FormMetricType.TimelineMetric,
      formId: 'form-id',
      formStatus: FormStatus.Draft,
      // @ts-expect-error - example metric name not in enum
      metricName: 'metricName',
      metricValue: 5,
      createdAt: new Date()
    }

    it('should ignore if no period', () => {
      const period = undefined
      const expectedPeriod = undefined
      updateMetricTotal(metric, period)
      expect(period).toEqual(expectedPeriod)
    })

    it('should set initial count for metric name if not yet set', () => {
      const period = { unknown: { count: 2 } }
      const expectedPeriod = { metricName: { count: 5 }, unknown: { count: 2 } }
      updateMetricTotal(metric, period)
      expect(period).toEqual(expectedPeriod)
    })

    it('should add total for metric name', () => {
      const period = { metricName: { count: 3 } }
      const expectedPeriod = { metricName: { count: 8 } } // 3 + inital metric value of 5
      updateMetricTotal(metric, period)
      expect(period).toEqual(expectedPeriod)
    })
  })

  describe('recalcMetricTotals', () => {
    it('should apportion timeline metrics into appropriate time windows', async () => {
      const timelineMetrics = /** @type {FormTimelineMetric[]} */ ([
        {
          type: FormMetricType.TimelineMetric,
          formId: 'form-id',
          formStatus: FormStatus.Live,
          metricName: FormMetricName.Submissions,
          metricValue: 5,
          createdAt: new Date('2025-12-10T10:00:00.000Z')
        },
        {
          type: FormMetricType.TimelineMetric,
          formId: 'form-id',
          formStatus: FormStatus.Live,
          metricName: FormMetricName.Submissions,
          metricValue: 1,
          createdAt: new Date('2026-01-01T10:00:00.000Z')
        },
        {
          type: FormMetricType.TimelineMetric,
          formId: 'form-id',
          formStatus: FormStatus.Live,
          metricName: FormMetricName.Submissions,
          metricValue: 6,
          createdAt: new Date('2025-12-29T10:00:00.000Z')
        },
        {
          type: FormMetricType.TimelineMetric,
          formId: 'form-id',
          formStatus: FormStatus.Live,
          metricName: FormMetricName.Submissions,
          metricValue: 4,
          createdAt: new Date('2025-12-30T10:00:00.000Z')
        },
        {
          type: FormMetricType.TimelineMetric,
          formId: 'form-id',
          formStatus: FormStatus.Live,
          metricName: FormMetricName.Submissions,
          metricValue: 3,
          createdAt: new Date('2025-12-31T10:00:00.000Z')
        },
        {
          type: FormMetricType.TimelineMetric,
          formId: 'form-id',
          formStatus: FormStatus.Live,
          metricName: FormMetricName.Submissions,
          metricValue: 1,
          createdAt: new Date('2025-11-20T10:00:00.000Z')
        },
        {
          type: FormMetricType.TimelineMetric,
          formId: 'form-id',
          formStatus: FormStatus.Draft,
          metricName: FormMetricName.Submissions,
          metricValue: 2,
          createdAt: new Date('2025-11-02T10:00:00.000Z')
        },
        // Within last 7 days
        createTimelineMetric(
          FormMetricName.NewFormsCreated,
          FormStatus.Draft,
          '2025-12-27',
          1
        ),
        createTimelineMetric(
          FormMetricName.NewFormsCreated,
          FormStatus.Draft,
          '2025-12-28',
          3
        ),
        createTimelineMetric(
          FormMetricName.NewFormsCreated,
          FormStatus.Draft,
          '2025-12-29',
          2
        ),
        // Previous 7 days i.e. days 7 - 14 ago
        createTimelineMetric(
          FormMetricName.NewFormsCreated,
          FormStatus.Draft,
          '2025-12-20',
          7
        ),
        createTimelineMetric(
          FormMetricName.NewFormsCreated,
          FormStatus.Draft,
          '2025-12-21',
          2
        ),
        // Prev 30 days
        createTimelineMetric(
          FormMetricName.NewFormsCreated,
          FormStatus.Draft,
          '2025-11-15',
          1
        ),
        createTimelineMetric(
          FormMetricName.NewFormsCreated,
          FormStatus.Draft,
          '2025-11-25',
          3
        ),
        // Previous year
        createTimelineMetric(
          FormMetricName.NewFormsCreated,
          FormStatus.Draft,
          '2024-04-20',
          1,
          'form-id-1'
        ),
        createTimelineMetric(
          FormMetricName.TimeToPublish,
          FormStatus.Live,
          '2024-05-03',
          14,
          'form-id-1'
        ),
        createTimelineMetric(
          FormMetricName.FormsRePublished,
          FormStatus.Live,
          '2024-05-03',
          1,
          'form-id-1'
        ),
        // A re-publish of the form
        createTimelineMetric(
          FormMetricName.FormsFirstPublished,
          FormStatus.Live,
          '2024-05-05',
          1,
          'form-id-1'
        )
      ])
      const mockAsyncIterator = createAsyncIterator(timelineMetrics)

      jest
        .mocked(getAllTimelineMetrics)
        // @ts-expect-error - resolves to an async iterator like FindCursor<FormSubmissionDocument>
        .mockReturnValueOnce(mockAsyncIterator)
        // @ts-expect-error - resolves to an async iterator like FindCursor<FormSubmissionDocument>
        .mockReturnValueOnce(mockAsyncIterator)

      const totals = await recalcFormMetrics(
        new Date('2026-01-01'),
        undefined,
        mockSession
      )

      expect(totals.last7Days?.NewFormsCreated.details).toHaveLength(3)
      expect(totals.last7Days?.Submissions.details).toHaveLength(4)
      // Remove 'details' attributes for comparison
      delete totals.last7Days?.NewFormsCreated.details
      delete totals.last7Days?.Submissions.details
      expect(totals.last7Days).toEqual({
        NewFormsCreated: {
          count: 6
        },
        Submissions: {
          count: 14
        }
      })
      expect(totals.prev7Days).toEqual({
        NewFormsCreated: {
          count: 9
        }
      })
      expect(totals.last30Days?.NewFormsCreated.details).toHaveLength(5)
      expect(totals.last30Days?.Submissions.details).toHaveLength(5)
      // Remove 'details' attributes for comparison
      delete totals.last30Days?.NewFormsCreated.details
      delete totals.last30Days?.Submissions.details
      expect(totals.last30Days).toEqual({
        NewFormsCreated: {
          count: 15
        },
        Submissions: {
          count: 19
        }
      })
      expect(totals.prev30Days).toEqual({
        NewFormsCreated: {
          count: 4
        },
        Submissions: {
          count: 1
        }
      })
      expect(totals.lastYear).toEqual({
        NewFormsCreated: {
          count: 19
        },
        Submissions: {
          count: 20
        }
      })
      expect(totals.prevYear).toEqual({
        FormsFirstPublished: {
          count: 1
        },
        FormsRePublished: {
          count: 1
        },
        NewFormsCreated: {
          count: 1
        },
        TimeToPublish: {
          count: 14
        }
      })
      expect(totals.allTime?.NewFormsCreated.details).toHaveLength(8)
      expect(totals.allTime?.FormsFirstPublished.details).toHaveLength(1)
      expect(totals.allTime?.FormsRePublished.details).toHaveLength(1)
      expect(totals.allTime?.Submissions.details).toHaveLength(6)
      // Remove 'details' attributes for comparison
      delete totals.allTime?.NewFormsCreated.details
      delete totals.allTime?.FormsFirstPublished.details
      delete totals.allTime?.FormsRePublished.details
      delete totals.allTime?.Submissions.details
      expect(totals.allTime).toEqual({
        Submissions: {
          count: 20
        },
        FormsFirstPublished: {
          count: 1
        },
        FormsRePublished: {
          count: 1
        },
        NewFormsCreated: {
          count: 20
        },
        TimeToPublish: {
          count: 14
        }
      })
      expect(totals.draftSubmissions).toEqual({
        'form-id': 2
      })
      expect(totals.liveSubmissions).toEqual({
        'form-id': 20
      })
      expect(totals.republished).toEqual({
        'form-id-1': 1
      })
      expect(totals.daysToPublish).toEqual({
        'form-id-1': 14
      })
    })
  })

  describe('collectTimelineMetricsFromAudit', () => {
    it('should save each metric', async () => {
      const testDate = new Date('2026-05-01')

      jest.mocked(getNumberOfFormsInDraft).mockResolvedValueOnce(17)
      jest
        .mocked(getAuditRecordsOfType)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(FIRST_CREATED_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(FIRST_PUBLISHED_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(REPUBLISHED_ITERATORS.all)

      jest
        .mocked(isFirstPublish)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)
      jest
        .mocked(getFirstDraft)
        // @ts-expect-error - partial mock of record
        .mockResolvedValue({ createdAt: new Date('2026-03-30') })

      await collectTimelineMetricsFromAudit(
        testDate,
        undefined,
        undefined,
        mockSession
      )
      expect(saveFormTimelineMetrics).toHaveBeenCalledTimes(6)
      expect(saveFormTimelineMetrics).toHaveBeenNthCalledWith(
        1,
        'form-id-1a',
        {
          createdAt: new Date('2026-03-30T00:00:00.000Z'),
          formStatus: 'draft',
          metricName: 'NewFormsCreated',
          metricValue: 1
        },
        expect.anything()
      )
      expect(saveFormTimelineMetrics).toHaveBeenNthCalledWith(
        2,
        'form-id-welsh',
        {
          createdAt: new Date('2026-04-01T00:00:00.000Z'),
          formStatus: 'draft',
          metricName: 'NewFormsCreated',
          metricValue: 1
        },
        expect.anything()
      )
      expect(saveFormTimelineMetrics).toHaveBeenNthCalledWith(
        3,
        'form-id-1a',
        {
          createdAt: new Date('2026-04-08T00:00:00.000Z'),
          formStatus: 'live',
          metricName: 'FormsFirstPublished',
          metricValue: 1
        },
        expect.anything()
      )
      expect(saveFormTimelineMetrics).toHaveBeenNthCalledWith(
        4,
        'form-id-1a',
        {
          createdAt: new Date('2026-04-08T00:00:00.000Z'),
          formStatus: 'live',
          metricName: 'TimeToPublish',
          metricValue: 9
        },
        expect.anything()
      )
      expect(saveFormTimelineMetrics).toHaveBeenNthCalledWith(
        5,
        'form-id-welsh',
        {
          createdAt: new Date('2026-04-14T00:00:00.000Z'),
          formStatus: 'live',
          metricName: 'FormsRePublished',
          metricValue: 1
        },
        expect.anything()
      )
      expect(saveFormTimelineMetrics).toHaveBeenNthCalledWith(
        6,
        'n/a',
        {
          createdAt: new Date('2026-05-01T00:00:00.000Z'),
          formStatus: 'draft',
          metricName: 'FormsInDraft',
          metricValue: 18
        },
        expect.anything()
      )
    })
  })

  describe('setMetricTotal', () => {
    it('should ignore if no period', () => {
      const period = undefined
      // @ts-expect-error - partial mock of metric
      setMetricTotal({ metricName: 'metric-name' }, period)
      expect(period).toBeUndefined()
    })

    it('should set count in period', () => {
      const period = {}
      // @ts-expect-error - partial mock of metric
      setMetricTotal({ metricName: 'metricName', metricValue: 7 }, period)
      expect(period).toEqual({ metricName: { count: 7 } })
    })
  })

  describe('updateMetricAverage', () => {
    it('should ignore if no period', () => {
      const period = undefined
      // @ts-expect-error - partial mock of metric
      updateMetricAverage({ metricName: 'metric-name' }, period)
      expect(period).toBeUndefined()
    })

    it('should set count in period when not initialised', () => {
      const metric = { metricName: 'myMetric', metricValue: 25 }
      const period = {}
      // @ts-expect-error - partial mock of metric
      updateMetricAverage(metric, period)
      expect(period).toEqual({ myMetric: { avgCount: 1, avgTotal: 25 } })
    })

    it('should continue count in period if exists', () => {
      const metric = { metricName: 'myMetric', metricValue: 25 }
      const period = { myMetric: { avgCount: 1, avgTotal: 100 } }
      // @ts-expect-error - partial mock of metric
      updateMetricAverage(metric, period)
      expect(period).toEqual({ myMetric: { avgCount: 2, avgTotal: 125 } })
    })
  })

  describe('generateReport', () => {
    it('should generate report', async () => {
      const mockNewSession = /** @type {any} */ ({
        endSession: jest.fn().mockResolvedValue(undefined)
      })
      jest.mocked(client.startSession).mockReturnValue(mockNewSession)

      const overviewMetrics = /** @type {WithId<FormOverviewMetric>[]} */ ([
        {
          _id: new ObjectId('69fb0727de574045cd8c0b0e'),
          type: FormMetricType.OverviewMetric,
          formId: 'form-id-1',
          formStatus: FormStatus.Live,
          summaryMetrics: {
            name: 'Form 1'
          },
          featureMetrics: {},
          submissionsCount: 5,
          updatedAt: new Date('2026-02-02')
        }
      ])
      jest.mocked(getAllOverviewMetrics).mockReturnValueOnce({
        // @ts-expect-error - partial data mock
        toArray: () => overviewMetrics
      })
      // @ts-expect-error - partial data mock
      jest.mocked(getMetricTotals).mockResolvedValueOnce([])
      const res = await generateReport({})
      expect(res).toEqual({
        overview: [
          {
            formId: 'form-id-1',
            formName: 'Form 1',
            formStatus: 'live',
            submissionsCount: 0,
            summaryMetrics: {
              name: 'Form 1',
              daysToPublish: 0,
              republished: 0
            },
            featureMetrics: {}
          }
        ],
        totals: []
      })
    })

    it('should generate report using filter criteria', async () => {
      const mockNewSession = /** @type {any} */ ({
        endSession: jest.fn().mockResolvedValue(undefined)
      })
      jest.mocked(client.startSession).mockReturnValue(mockNewSession)

      const overviewMetrics = /** @type {WithId<FormOverviewMetric>[]} */ ([
        {
          _id: new ObjectId('69fb0727de574045cd8c0b0e'),
          type: FormMetricType.OverviewMetric,
          formId: 'form-id-1',
          formStatus: FormStatus.Live,
          summaryMetrics: {
            name: 'Form 1'
          },
          featureMetrics: {},
          submissionsCount: 5,
          updatedAt: new Date('2026-02-02')
        }
      ])
      jest.mocked(getAllOverviewMetrics).mockReturnValueOnce({
        // @ts-expect-error - partial data mock
        toArray: () => overviewMetrics
      })
      // @ts-expect-error - partial data mock
      jest.mocked(getMetricTotals).mockResolvedValueOnce([])
      await generateReport({ searchText: 'abc def', org: ['org 1'] })
      expect(getAllOverviewMetrics).toHaveBeenCalledWith(
        {
          org: ['org 1'],
          searchText: 'abc def'
        },
        expect.anything()
      )
    })
  })

  describe('applyExtraColumns', () => {
    it('should apply submission counts and others to do with publishing', () => {
      const metrics = {
        totals: {
          liveSubmissions: {
            'form-id-1': 5,
            'form-id-2': 7
          },
          draftSubmissions: {
            'form-id-1': 6,
            'form-id-2': 9
          },
          daysToPublish: {
            'form-id-1': 15
          },
          republished: {
            'form-id-1': 2
          }
        },
        overview: [
          {
            formId: 'form-id-1',
            formStatus: FormStatus.Live,
            summaryMetrics: {
              name: 'Form 1'
            }
          },
          {
            formId: 'form-id-2',
            formStatus: FormStatus.Draft,
            summaryMetrics: {
              name: 'Form 2'
            }
          }
        ]
      }
      // @ts-expect-error - partial data mock
      const res = applyExtraColumns(metrics)
      expect(res).toEqual([
        {
          formId: 'form-id-1',
          formName: 'Form 1',
          formStatus: 'live',
          submissionsCount: 5,
          summaryMetrics: {
            daysToPublish: 15,
            republished: 2,
            name: 'Form 1'
          },
          featureMetrics: undefined
        },
        {
          formId: 'form-id-2',
          formName: 'Form 2',
          formStatus: 'draft',
          submissionsCount: 9,
          summaryMetrics: {
            daysToPublish: undefined,
            republished: undefined,
            name: 'Form 2'
          },
          featureMetrics: undefined
        }
      ])
    })
  })

  describe('clearMetricsDatabase', () => {
    /**
     * @param { string | null } earliestDate
     */
    function setupMocks(earliestDate) {
      jest.mocked(clearMetricsData).mockResolvedValueOnce()
      // @ts-expect-error - partial mock of response
      jest.mocked(getJson).mockResolvedValueOnce({ body: { earliestDate } })
      const mockNewSession = /** @type {any} */ ({
        withTransaction: jest.fn().mockImplementation(async (callback) => {
          return await callback()
        }),
        endSession: jest.fn().mockResolvedValue(undefined)
      })
      jest.mocked(client.startSession).mockReturnValue(mockNewSession)
      return mockNewSession
    }

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date('2026-11-27T03:00:00.000Z'))
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('should retain metrics up to the day of the earliest submission', async () => {
      const session = setupMocks('2025-08-05T14:22:33.000Z')
      await clearMetricsDatabase()
      expect(getJson).toHaveBeenCalledWith(
        new URL('http://localhost:3002/report/earliest-submission'),
        {}
      )
      expect(clearMetricsData).toHaveBeenCalledWith(
        session,
        new Date('2025-08-05T03:00:00.000Z')
      )
    })

    it('should clear all metrics if there are no submissions', async () => {
      const session = setupMocks(null)
      await clearMetricsDatabase()
      expect(clearMetricsData).toHaveBeenCalledWith(session, undefined)
    })

    it('should clear all metrics if earliest submission is before reporting began', async () => {
      const session = setupMocks('2025-07-01T23:59:59.000Z')
      await clearMetricsDatabase()
      expect(clearMetricsData).toHaveBeenCalledWith(session, undefined)
    })

    it('should not clear anything if the earliest submission cannot be determined', async () => {
      jest.mocked(getJson).mockRejectedValueOnce(new Error('api down'))
      await expect(clearMetricsDatabase()).rejects.toThrow('api down')
      expect(clearMetricsData).not.toHaveBeenCalled()
    })
  })

  describe('collectMetrics', () => {
    it('should skip if reporting is up-to-date', async () => {
      const lastRunDate = new Date('2026-03-09T04:00:00.000Z')
      const currentRunDate = new Date('2026-03-10T03:00:00.000Z')
      const res = await collectMetrics(
        currentRunDate,
        lastRunDate,
        30,
        mockSession
      )
      expect(res).toEqual({
        success: false,
        message: 'Skipped',
        endDate: undefined,
        processMoreBatches: false
      })
    })

    it('should skip if reporting is ahead', async () => {
      const lastRunDate = new Date('2026-03-11T04:00:00.000Z')
      const currentRunDate = new Date('2026-03-10T03:00:00.000Z')
      const res = await collectMetrics(
        currentRunDate,
        lastRunDate,
        30,
        mockSession
      )
      expect(res).toEqual({
        success: false,
        message: 'Skipped',
        endDate: undefined,
        processMoreBatches: false
      })
    })

    it('should skip if reporting is ahead only by a minute', async () => {
      const lastRunDate = new Date('2026-03-10T03:01:00.000Z')
      const currentRunDate = new Date('2026-03-10T03:00:00.000Z')
      const res = await collectMetrics(
        currentRunDate,
        lastRunDate,
        30,
        mockSession
      )
      expect(res).toEqual({
        success: false,
        message: 'Skipped',
        endDate: undefined,
        processMoreBatches: false
      })
    })

    it('should run for single day of processing', async () => {
      const lastRunDate = new Date('2026-05-11T15:56:04.364Z')
      const currentRunDate = new Date('2026-05-13T03:00:00.000Z')

      const mockNewSession = /** @type {any} */ ({
        withTransaction: jest.fn().mockImplementation(async (callback) => {
          return await callback()
        }),
        endSession: jest.fn().mockResolvedValue(undefined)
      })
      jest.mocked(client.startSession).mockReturnValue(mockNewSession)
      jest
        .mocked(getJson)
        .mockResolvedValueOnce({
          response: {},
          body: { data: [], totalItems: 0 }
        })
        .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })
        .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })

      jest
        .mocked(getAuditRecordsOfType)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(FIRST_CREATED_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(DRAFT_CREATED_FROM_LIVE_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(FIRST_PUBLISHED_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(FIRST_CREATED_ITERATORS.welsh)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(DRAFT_CREATED_FROM_LIVE_ITERATORS.welsh)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(FIRST_PUBLISHED_ITERATORS.welsh)

      const mockAsyncIteratorBlankSet = createAsyncIterator([])
      jest
        .mocked(getAuditRecordsOfType)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValue(mockAsyncIteratorBlankSet)

      jest
        .mocked(getAllTimelineMetrics)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(mockAsyncIteratorBlankSet)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(mockAsyncIteratorBlankSet)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValue(mockAsyncIteratorBlankSet)

      const res = await collectMetrics(
        currentRunDate,
        lastRunDate,
        30,
        mockSession
      )
      expect(res).toEqual({
        success: true,
        message: 'Completed ok',
        endDate: new Date('2026-05-12T03:00:00.000Z'),
        processMoreBatches: false
      })
      expect(getJson).toHaveBeenCalledTimes(3)
      const calls = jest.mocked(getJson).mock.calls
      expect(calls[0][0].href).toBe(
        'http://localhost:3001/report/overview?page=1&perPage=20'
      )
      expect(calls[1][0].href).toBe(
        'http://localhost:3002/report/timeline?date=2026-05-12T15:56:04.364Z'
      )
      expect(calls[2][0].href).toBe(
        'http://localhost:3002/report/timeline?date=2026-05-12T15:56:04.364Z&language=cy'
      )
      expect(getAuditRecordsOfType).toHaveBeenCalledTimes(16)
      expect(getAuditRecordsOfType).toHaveBeenNthCalledWith(
        1,
        'FORM_CREATED',
        undefined,
        new Date('2026-05-12T15:56:04.364Z'),
        undefined,
        expect.anything()
      )
      expect(getAuditRecordsOfType).toHaveBeenNthCalledWith(
        2,
        'FORM_LIVE_CREATED_FROM_DRAFT',
        undefined,
        new Date('2026-05-12T15:56:04.364Z'),
        undefined,
        expect.anything(),
        { createdAt: 1 }
      )
      expect(getAuditRecordsOfType).toHaveBeenNthCalledWith(
        5,
        'IDENTITY_REGISTRATION',
        undefined,
        new Date('2026-05-12T15:56:04.364Z'),
        undefined,
        expect.anything(),
        { createdAt: 1 }
      )
      expect(getAuditRecordsOfType).toHaveBeenNthCalledWith(
        3,
        'FORM_CREATED',
        undefined,
        new Date('2026-05-12T15:56:04.364Z'),
        expect.anything(),
        expect.anything()
      )
      expect(getAuditRecordsOfType).toHaveBeenNthCalledWith(
        4,
        'FORM_LIVE_CREATED_FROM_DRAFT',
        undefined,
        new Date('2026-05-12T15:56:04.364Z'),
        expect.anything(),
        expect.anything(),
        { createdAt: 1 } // Overrides sort option
      )
      expect(getAuditRecordsOfType).toHaveBeenNthCalledWith(
        15,
        'FORM_UPDATED',
        'COPY_PAGE',
        new Date('2026-05-12T15:56:04.364Z'),
        undefined,
        expect.anything(),
        { createdAt: 1 }
      )
      expect(getAuditRecordsOfType).toHaveBeenNthCalledWith(
        16,
        'FORM_COPIED',
        undefined,
        new Date('2026-05-12T15:56:04.364Z'),
        undefined,
        expect.anything(),
        { createdAt: 1 }
      )
    })

    it('should loop if multiple days to report', async () => {
      const lastRunDate = new Date('2026-03-06T04:00:00.000Z')
      const currentRunDate = new Date('2026-03-10T03:00:00.000Z')

      const mockNewSession = /** @type {any} */ ({
        withTransaction: jest.fn().mockImplementation(async (callback) => {
          return await callback()
        }),
        endSession: jest.fn().mockResolvedValue(undefined)
      })
      jest.mocked(client.startSession).mockReturnValue(mockNewSession)
      jest
        .mocked(getJson)
        .mockResolvedValueOnce({
          response: {},
          body: { data: [] }
        })
        .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })
        .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })
        .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })
        .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })
        .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })
        .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })
        .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })
        .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })

      jest
        .mocked(getAuditRecordsOfType)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(FIRST_CREATED_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(DRAFT_CREATED_FROM_LIVE_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(FIRST_PUBLISHED_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(FIRST_CREATED_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(DRAFT_CREATED_FROM_LIVE_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(FIRST_PUBLISHED_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(FIRST_CREATED_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(DRAFT_CREATED_FROM_LIVE_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(FIRST_PUBLISHED_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(FIRST_CREATED_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(DRAFT_CREATED_FROM_LIVE_ITERATORS.all)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(FIRST_PUBLISHED_ITERATORS.all)

      const mockAsyncIteratorBlankSet = createAsyncIterator([])
      jest
        .mocked(getAuditRecordsOfType)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValue(mockAsyncIteratorBlankSet)

      jest
        .mocked(getAllTimelineMetrics)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(mockAsyncIteratorBlankSet)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(mockAsyncIteratorBlankSet)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(mockAsyncIteratorBlankSet)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(mockAsyncIteratorBlankSet)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValue(mockAsyncIteratorBlankSet)

      const res = await collectMetrics(
        currentRunDate,
        lastRunDate,
        30,
        mockSession
      )

      expect(res).toEqual({
        success: true,
        message: 'Completed ok',
        endDate: new Date('2026-03-09T03:00:00.000Z'),
        processMoreBatches: false
      })
      expect(getJson).toHaveBeenCalledTimes(7)
      const calls = jest.mocked(getJson).mock.calls
      expect(calls[0][0].href).toBe(
        'http://localhost:3001/report/overview?page=1&perPage=20'
      )
      expect(calls[1][0].href).toBe(
        'http://localhost:3002/report/timeline?date=2026-03-07T04:00:00.000Z'
      )
      expect(calls[2][0].href).toBe(
        'http://localhost:3002/report/timeline?date=2026-03-07T04:00:00.000Z&language=cy'
      )
      expect(calls[3][0].href).toBe(
        'http://localhost:3002/report/timeline?date=2026-03-08T04:00:00.000Z'
      )
      expect(calls[4][0].href).toBe(
        'http://localhost:3002/report/timeline?date=2026-03-08T04:00:00.000Z&language=cy'
      )
      expect(calls[5][0].href).toBe(
        'http://localhost:3002/report/timeline?date=2026-03-09T04:00:00.000Z'
      )
      expect(calls[6][0].href).toBe(
        'http://localhost:3002/report/timeline?date=2026-03-09T04:00:00.000Z&language=cy'
      )
    })

    // Regression guard: the processMoreBatches comparison MUST remain '<='
    // (inclusive) and must NOT be reverted to '<'. After the while loop,
    // reportDate is one day ahead of the last processed date. With a one-day
    // batch that ends on the day before yesterday, reportDate lands exactly
    // on 'yesterday' - which still needs collecting. '<=' correctly schedules
    // another batch; '<' would stop here and 'yesterday' would never be
    // collected.
    it('should request more batches when the next report date is exactly yesterday (inclusive boundary)', async () => {
      const lastRunDate = new Date('2026-03-06T04:00:00.000Z')
      const currentRunDate = new Date('2026-03-10T03:00:00.000Z')

      const mockNewSession = /** @type {any} */ ({
        withTransaction: jest.fn().mockImplementation(async (callback) => {
          return await callback()
        }),
        endSession: jest.fn().mockResolvedValue(undefined)
      })
      jest.mocked(client.startSession).mockReturnValue(mockNewSession)
      jest
        .mocked(getJson)
        .mockResolvedValueOnce({ response: {}, body: { data: [] } })
        .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })
        .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })
        .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })
        .mockResolvedValueOnce({ response: {}, body: { timeline: [] } })

      const mockAsyncIteratorBlankSet = createAsyncIterator([])
      jest
        .mocked(getAuditRecordsOfType)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValue(mockAsyncIteratorBlankSet)
      jest
        .mocked(getAllTimelineMetrics)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValue(mockAsyncIteratorBlankSet)

      // One-day batch ending on 2026-03-08 (the day before yesterday), so the
      // next report date is 2026-03-09 - exactly yesterday relative to the
      // 2026-03-10 run date.
      const res = await collectMetrics(
        currentRunDate,
        lastRunDate,
        1,
        mockSession
      )

      // Must be true. A '<' comparison would (incorrectly) yield false here.
      expect(res.processMoreBatches).toBe(true)
      expect(res.endDate).toEqual(new Date('2026-03-08T04:00:00.000Z'))
    })
  })

  describe('getOverviewMetricsForForms', () => {
    it('should call correct URL with correct query params', async () => {
      jest
        .mocked(getJson)
        .mockResolvedValueOnce({ body: ['res1'], response: {} })
      const res = await getOverviewMetricsForForms(1, 20)
      expect(res).toEqual(['res1'])
      expect(getJson).toHaveBeenCalledWith(
        new URL('http://localhost:3001/report/overview?page=1&perPage=20'),
        {}
      )
    })
  })

  describe('generateReportForForm', () => {
    it('should generate metrics for a single form', async () => {
      const mockNewSession = /** @type {any} */ ({
        endSession: jest.fn().mockResolvedValue(undefined)
      })
      jest.mocked(client.startSession).mockReturnValue(mockNewSession)

      const timelineSet = [
        createTimelineMetric(
          FormMetricName.NewFormsCreated,
          FormStatus.Draft,
          '2024-04-20',
          1,
          'form-id-1'
        ),
        createTimelineMetric(
          FormMetricName.NewFormsCreated,
          FormStatus.Draft,
          '2024-04-23',
          1,
          'form-id-welsh'
        )
      ]

      const mockAsyncIteratorTimelineSet = {
        [Symbol.asyncIterator]: function* () {
          for (const metric of timelineSet) {
            yield metric
          }
        }
      }
      jest
        .mocked(getAllTimelineMetrics)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(mockAsyncIteratorTimelineSet)
      jest
        .mocked(getFormTimelineMetricsCursor)
        // @ts-expect-error - resolves to an async iterator like FindCursor<AuditRecordInput>
        .mockReturnValueOnce(mockAsyncIteratorTimelineSet)
      jest.mocked(getMetricTotals).mockResolvedValueOnce(
        // @ts-expect-error - partial mock of data
        {
          earliestDate: new Date('2026-01-01'),
          updatedAt: new Date('2026-05-01')
        }
      )

      const res = await generateReportForForm('form-id-1', undefined)
      expect(res).toEqual({
        totals: {
          last7Days: {},
          prev7Days: {},
          last30Days: {},
          prev30Days: {},
          lastYear: {},
          prevYear: {},
          allTime: {
            [FormMetricName.NewFormsCreated]: {
              count: 2,
              details: [
                {
                  createdAt: new Date('2024-04-20T00:00:00.000Z'),
                  formId: 'form-id-1',
                  metricValue: 1
                },
                {
                  createdAt: new Date('2024-04-23T00:00:00.000Z'),
                  formId: 'form-id-welsh',
                  metricValue: 1
                }
              ]
            }
          },
          liveSubmissions: {},
          draftSubmissions: {},
          daysToPublish: {},
          republished: {},
          earliestDate: new Date('2026-01-01'),
          updatedAt: new Date('2026-05-01')
        }
      })
    })
  })
  describe('generateDrilldownReport', () => {
    it('should generate drilldown report', async () => {
      const mockNewSession = /** @type {any} */ ({
        endSession: jest.fn().mockResolvedValue(undefined)
      })
      jest.mocked(client.startSession).mockReturnValue(mockNewSession)

      const drilldownMetrics = /** @type {WithId<FormDrilldownMetric>[]} */ ([
        {
          type: FormMetricType.DrilldownMetric,
          formId: 'form-id-1',
          createdAt: new Date('2026-02-02')
        }
      ])
      // @ts-expect-error - partial mock of data
      jest.mocked(getDrilldownRecords).mockReturnValueOnce(drilldownMetrics)

      const res = await generateDrilldownReport(
        'last7Days',
        FormMetricName.NewFormsCreated,
        undefined
      )
      expect(res).toEqual({
        drilldownRows: [
          {
            createdAt: new Date('2026-02-02'),
            formId: 'form-id-1',
            type: FormMetricType.DrilldownMetric
          }
        ]
      })
    })
  })
})

/**
 * @import { WithId } from 'mongodb'
 * @import { AuditRecordInput, FormDrilldownMetric, FormOverviewMetric, FormTimelineMetric } from '@defra/forms-model'
 */
