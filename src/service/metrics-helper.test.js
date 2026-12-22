import {
  AuditEventMessageType,
  CopyAnswersMetricName,
  CopyFormMetricName,
  CopyPageMetricName,
  FormMetricName,
  FormMetricType,
  FormStatus,
  FunctionalAreaType,
  SigninMetricName
} from '@defra/forms-model'
import { ObjectId } from 'mongodb'

import { client } from '~/src/mongo.js'
import { getAuditRecordsOfType } from '~/src/repositories/audit-record-repository.js'
import { saveFunctionalAreaTimelineMetrics } from '~/src/repositories/metrics-func-area-repository.js'
import {
  getAllOverviewMetrics,
  getAllTimelineMetrics,
  getFunctionalAreaMetricFromPreviousDay,
  getFunctionalAreaMetricTotals
} from '~/src/repositories/metrics-repository.js'
import {
  applySubmissionCountsForFunctionalArea,
  collectFunctionalAreaMetricsFromAuditByType,
  generateFunctionalAreaReport,
  recalcFunctionalAreaMetrics
} from '~/src/service/metrics-functional-area.js'
import {
  CalculationTypes,
  calcAverages,
  constructPeriodTimeslots,
  createFormMap,
  formatDateOnly,
  getMetricCalcType,
  getMetricFormId,
  getMetricFormStatus,
  isCountedPerForm,
  isDraftSubmission,
  isLiveSubmission,
  setTimeOnDate
} from '~/src/service/metrics-helper.js'
import {
  handleAllTimeslots,
  handleDraftSubmissions,
  handleLiveSubmissions,
  handleMetricValue,
  handleTimeslot,
  updateMetricTotal
} from '~/src/service/metrics-totals.js'

jest.mock('~/src/repositories/audit-record-repository.js')
jest.mock('~/src/repositories/metrics-func-area-repository.js')
jest.mock('~/src/repositories/metrics-repository.js')
jest.mock('~/src/mongo.js', () => ({
  client: {
    startSession: jest.fn()
  }
}))

/**
 * @param {object[]} rows
 */
function createAsyncIterator(rows) {
  const sortedRows = [...rows]
  const cursor = {
    sort: jest.fn(),
    [Symbol.asyncIterator]: async function* () {
      for (const row of sortedRows) {
        yield await Promise.resolve(row)
      }
    }
  }
  cursor.sort.mockImplementation(
    /** @param {{ createdAt: 1 | -1 }} order */
    (order) => {
      sortedRows.sort((left, right) => {
        if (
          !('createdAt' in left) ||
          !(left.createdAt instanceof Date) ||
          !('createdAt' in right) ||
          !(right.createdAt instanceof Date)
        ) {
          throw new Error('Sorted cursor rows must have a createdAt date')
        }
        return (
          (left.createdAt.getTime() - right.createdAt.getTime()) *
          order.createdAt
        )
      })
      return cursor
    }
  )
  return cursor
}

/**
 * @param {object[]} rows
 * @returns {FindCursor<WithId<AuditRecordInput>>}
 */
function createAuditCursor(rows) {
  return /** @type {FindCursor<WithId<AuditRecordInput>>} */ (
    /** @type {unknown} */ (createAsyncIterator(rows))
  )
}

describe('metrics-helper', () => {
  const session = /** @type {any} */ ({
    endSession: jest.fn().mockResolvedValue(undefined)
  })

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(client.startSession).mockReturnValue(session)
    session.endSession.mockResolvedValue(undefined)
  })

  describe('calcAverages', () => {
    it('replaces average totals with averages and preserves count metrics', () => {
      const totals = {
        last7Days: {
          [FormMetricName.TimeToPublish]: { avgTotal: 20, avgCount: 4 },
          [FormMetricName.NewFormsCreated]: { count: 5 }
        },
        allTime: {
          [FormMetricName.TimeToPublish]: { avgTotal: 9, avgCount: 3 }
        }
      }

      expect(calcAverages(totals)).toEqual({
        last7Days: {
          [FormMetricName.TimeToPublish]: { count: 5 },
          [FormMetricName.NewFormsCreated]: { count: 5 }
        },
        allTime: {
          [FormMetricName.TimeToPublish]: { count: 3 }
        }
      })
    })
  })

  describe('setTimeOnDate', () => {
    it('should set time on date', () => {
      const testDateStr = '2026-02-05'
      const expectedDate = new Date('2026-02-05T08:59:34.000Z')
      expect(setTimeOnDate(testDateStr, expectedDate)).toEqual(expectedDate)
    })
  })

  describe('formatDateOnly', () => {
    it('formats a date without its time component', () => {
      expect(formatDateOnly(new Date('2026-02-05T08:59:34.000Z'))).toBe(
        '2026-02-05'
      )
    })
  })

  describe('getMetricCalcType', () => {
    it('should return the configured calculation type', () => {
      expect(getMetricCalcType(FormMetricName.Submissions)).toBe(
        CalculationTypes.AccumulationWithDrilldown
      )
    })

    it('accumulates copy form metrics', () => {
      expect(getMetricCalcType(CopyFormMetricName.CopyForm)).toBe(
        CalculationTypes.Accumulation
      )
    })

    it('defaults unconfigured metrics to accumulation', () => {
      expect(getMetricCalcType(SigninMetricName.Registration)).toBe(
        CalculationTypes.Accumulation
      )
    })
  })

  describe('createFormMap', () => {
    it('creates a map from form submission totals and handles missing totals', () => {
      expect(createFormMap({ 'form-1': 3 })).toEqual(new Map([['form-1', 3]]))
      expect(createFormMap(undefined)).toEqual(new Map())
    })
  })

  describe('handleTimeslot', () => {
    const metric = /** @type {FormTimelineMetric} */ ({
      metricName: FormMetricName.FormsInDraft,
      formStatus: FormStatus.Draft,
      metricValue: 3
    })
    const startOfSlot = new Date('2026-05-01T00:00:00.000Z')
    const endOfSlot = new Date('2026-05-02T00:00:00.000Z')

    it('includes the start and the instant before the exclusive end', () => {
      const period = /** @type {Record<string, { count?: number }>} */ ({})
      handleTimeslot(
        metric,
        period,
        CalculationTypes.Accumulation,
        startOfSlot,
        startOfSlot,
        endOfSlot
      )
      handleTimeslot(
        metric,
        period,
        CalculationTypes.Accumulation,
        new Date(endOfSlot.getTime() - 1),
        startOfSlot,
        endOfSlot
      )

      expect(period).toEqual({ FormsInDraft: { count: 6 } })
    })

    it('excludes the instant before the start and the exclusive end', () => {
      const period = /** @type {Record<string, { count?: number }>} */ ({})
      handleTimeslot(
        metric,
        period,
        CalculationTypes.Accumulation,
        new Date('2026-04-30T23:59:59.999Z'),
        startOfSlot,
        endOfSlot
      )
      handleTimeslot(
        metric,
        period,
        CalculationTypes.Accumulation,
        endOfSlot,
        startOfSlot,
        endOfSlot
      )

      expect(period).toEqual({})
    })
  })

  describe('handleAllTimeslots', () => {
    const reportingDate = new Date(2026, 4, 10, 12)
    const reportEnd = new Date(2026, 4, 11)
    const metric = /** @type {WithId<FormTimelineMetric>} */ ({
      metricName: FormMetricName.NewFormsCreated,
      formStatus: FormStatus.Draft,
      formId: 'form-id',
      metricValue: 1,
      createdAt: reportingDate
    })

    /** @type {Array<['last7Days' | 'last30Days' | 'lastYear', 'prev7Days' | 'prev30Days' | 'prevYear', Date, Date]>} */
    const periods = [
      ['last7Days', 'prev7Days', new Date(2026, 4, 4), new Date(2026, 3, 27)],
      [
        'last30Days',
        'prev30Days',
        new Date(2026, 3, 11),
        new Date(2026, 2, 12)
      ],
      ['lastYear', 'prevYear', new Date(2025, 4, 11), new Date(2024, 4, 11)]
    ]

    it.each(periods)(
      'assigns %s and %s boundaries without overlap',
      (last, previous, boundary, previousStart) => {
        const timeslots = constructPeriodTimeslots(reportingDate)

        /** @type {Array<[Date, boolean, boolean]>} */
        const cases = [
          [new Date(previousStart.getTime() - 1), false, false],
          [previousStart, false, true],
          [new Date(boundary.getTime() - 1), false, true],
          [boundary, true, false],
          [new Date(reportEnd.getTime() - 1), true, false],
          [reportEnd, false, false]
        ]
        for (const [createdAt, expectedLast, expectedPrevious] of cases) {
          const totals = /** @type {FormTotalsMetric} */ ({
            last7Days: {},
            prev7Days: {},
            last30Days: {},
            prev30Days: {},
            lastYear: {},
            prevYear: {},
            allTime: {}
          })

          handleAllTimeslots(
            metric,
            totals,
            CalculationTypes.Accumulation,
            createdAt,
            timeslots
          )

          expect(Boolean(totals[last]?.NewFormsCreated)).toBe(expectedLast)
          expect(Boolean(totals[previous]?.NewFormsCreated)).toBe(
            expectedPrevious
          )
          expect(totals.allTime?.NewFormsCreated.count).toBe(1)
        }
      }
    )

    it('includes leap day in the reporting year and keeps years adjacent', () => {
      const timeslots = constructPeriodTimeslots(new Date(2024, 1, 29, 12))

      expect(timeslots.reportEnd).toEqual(new Date(2024, 2, 1))
      expect(timeslots.oneYearAgo).toEqual(new Date(2023, 2, 1))
      expect(timeslots.twoYearsAgo).toEqual(new Date(2022, 2, 1))
    })
  })

  describe('handleMetricValue', () => {
    it('should handle accumulation with drilldown', () => {
      const metric = /** @type {FormTimelineMetric} */ ({
        metricName: FormMetricName.Submissions,
        formStatus: FormStatus.Live,
        metricValue: 5
      })
      const period = { Submissions: { count: 1 } }
      handleMetricValue(
        metric,
        period,
        CalculationTypes.AccumulationWithDrilldown
      )
      expect(period).toEqual({
        Submissions: {
          count: 6
        }
      })
    })

    it('should handle accumulation', () => {
      const metric = /** @type {FormTimelineMetric} */ ({
        metricName: FormMetricName.FormsInDraft,
        formStatus: FormStatus.Live,
        metricValue: 3
      })
      const period = { FormsInDraft: { count: 1 } }
      handleMetricValue(metric, period, CalculationTypes.Accumulation)
      expect(period).toEqual({
        FormsInDraft: {
          count: 4
        }
      })
    })

    it('should handle snapshot', () => {
      const metric = /** @type {FormTimelineMetric} */ ({
        metricName: FormMetricName.TimeToPublish,
        formStatus: FormStatus.Live,
        metricValue: 3
      })
      const period = { TimeToPublish: { count: 7 } }
      handleMetricValue(metric, period, CalculationTypes.Snapshot)
      expect(period).toEqual({
        TimeToPublish: {
          count: 3
        }
      })
    })

    it('should handle average', () => {
      const metric = /** @type {FormTimelineMetric} */ ({
        metricName: FormMetricName.TimeToPublish,
        formStatus: FormStatus.Live,
        metricValue: 3
      })
      const period = { TimeToPublish: { avgCount: 1, avgTotal: 15 } }
      // @ts-expect-error - partial mock of data
      handleMetricValue(metric, period, CalculationTypes.Average)
      expect(period).toEqual({
        TimeToPublish: {
          avgCount: 2,
          avgTotal: 18
        }
      })
    })

    it('initializes an average and ignores a missing period', () => {
      const metric = /** @type {FormTimelineMetric} */ ({
        metricName: FormMetricName.TimeToPublish,
        formStatus: FormStatus.Live,
        metricValue: 3
      })
      const period =
        /** @type {Record<string, { count?: number, avgTotal?: number, avgCount?: number }>} */ ({})
      const missingAverageValues =
        /** @type {Record<string, { count?: number, avgTotal?: number, avgCount?: number }>} */ ({
          [FormMetricName.TimeToPublish]: {
            avgTotal: undefined,
            avgCount: undefined
          }
        })

      handleMetricValue(metric, period, CalculationTypes.Average)
      handleMetricValue(metric, missingAverageValues, CalculationTypes.Average)
      handleMetricValue(metric, undefined, CalculationTypes.Average)

      expect(period).toEqual({
        [FormMetricName.TimeToPublish]: { avgTotal: 3, avgCount: 1 }
      })
      expect(missingAverageValues).toEqual({
        [FormMetricName.TimeToPublish]: { avgTotal: 3, avgCount: 1 }
      })
    })

    it('ignores non-live form submissions when accumulating', () => {
      const metric = /** @type {FormTimelineMetric} */ ({
        metricName: FormMetricName.Submissions,
        formStatus: FormStatus.Draft,
        metricValue: 3
      })
      const period = /** @type {Record<string, { count?: number }>} */ ({})

      handleMetricValue(metric, period, CalculationTypes.Accumulation)

      expect(period).toEqual({})
    })

    it('keeps only minimal detail when saving accumulation drilldowns', () => {
      const metric = /** @type {FormTimelineMetric} */ ({
        metricName: FormMetricName.NewFormsCreated,
        formId: 'form-1',
        formStatus: FormStatus.Draft,
        metricValue: 2,
        createdAt: new Date('2026-05-01T10:00:00.000Z'),
        language: 'cy'
      })
      const period = /** @type {Record<string, { count?: number }>} */ ({})

      handleMetricValue(
        metric,
        period,
        CalculationTypes.AccumulationWithDrilldown,
        true
      )

      expect(period).toEqual({
        [FormMetricName.NewFormsCreated]: {
          count: 2,
          details: [
            {
              formId: 'form-1',
              metricValue: 2,
              createdAt: new Date('2026-05-01T10:00:00.000Z')
            }
          ]
        }
      })
    })

    it('does nothing when the period is unavailable and rejects unsupported calculations', () => {
      const metric = /** @type {FormTimelineMetric} */ ({
        metricName: FormMetricName.FormsInDraft,
        formStatus: FormStatus.Draft,
        metricValue: 3
      })
      const period = /** @type {Record<string, { count?: number }>} */ ({})

      expect(() => {
        handleMetricValue(metric, undefined, CalculationTypes.Snapshot)
      }).not.toThrow()
      expect(() => {
        handleMetricValue(metric, period, 'Unsupported')
      }).toThrow('Unsupported calculation type: Unsupported')
    })
  })

  describe('submission helpers', () => {
    // @ts-expect-error - functional-area metric names are not FormMetricName values
    const liveSubmission = /** @type {FormTimelineMetric} */ ({
      type: FormMetricType.TimelineMetric,
      metricName: CopyAnswersMetricName.CopyAnswersSubmission,
      formId: 'live-form',
      formStatus: FormStatus.Live,
      metricValue: 3,
      createdAt: new Date('2026-05-01T10:00:00.000Z')
    })
    const draftSubmission = /** @type {FormTimelineMetric} */ ({
      ...liveSubmission,
      formId: 'draft-form',
      formStatus: FormStatus.Draft,
      metricValue: 2
    })

    it('recognises live and draft form and functional-area submissions', () => {
      expect(isLiveSubmission(liveSubmission)).toBe(true)
      expect(isDraftSubmission(draftSubmission)).toBe(true)
      expect(
        isLiveSubmission({
          ...liveSubmission,
          metricName: FormMetricName.Submissions
        })
      ).toBe(true)
      expect(
        isDraftSubmission({
          ...draftSubmission,
          metricName: FormMetricName.Submissions
        })
      ).toBe(true)
      expect(isDraftSubmission(liveSubmission)).toBe(false)
      expect(isLiveSubmission(draftSubmission)).toBe(false)
    })

    it('adds only matching submission metrics to each form map', () => {
      const liveCounts = new Map()
      const draftCounts = new Map()

      handleLiveSubmissions(liveSubmission, liveCounts)
      handleLiveSubmissions({ ...liveSubmission, metricValue: 4 }, liveCounts)
      handleLiveSubmissions(draftSubmission, liveCounts)
      handleDraftSubmissions(draftSubmission, draftCounts)
      handleDraftSubmissions(liveSubmission, draftCounts)

      expect(liveCounts).toEqual(new Map([['live-form', 7]]))
      expect(draftCounts).toEqual(new Map([['draft-form', 2]]))
    })
  })

  describe('collectFunctionalAreaMetricsFromAuditByType', () => {
    it('stores one functional-area metric for each matching audit event', async () => {
      const createdAt = new Date('2026-05-01T10:00:00.000Z')
      jest
        .mocked(getAuditRecordsOfType)
        .mockReturnValue(
          createAuditCursor([
            { createdAt },
            { createdAt, data: { formId: 'form-1' } }
          ])
        )

      await collectFunctionalAreaMetricsFromAuditByType(
        AuditEventMessageType.IDENTITY_REGISTRATION,
        SigninMetricName.Registration,
        createdAt,
        session
      )

      expect(getAuditRecordsOfType).toHaveBeenCalledWith(
        AuditEventMessageType.IDENTITY_REGISTRATION,
        undefined,
        createdAt,
        undefined,
        session,
        { createdAt: 1 }
      )
      expect(saveFunctionalAreaTimelineMetrics).toHaveBeenCalledTimes(2)
      expect(saveFunctionalAreaTimelineMetrics).toHaveBeenNthCalledWith(
        1,
        {
          metricName: SigninMetricName.Registration,
          metricValue: 1,
          createdAt
        },
        session
      )
      expect(saveFunctionalAreaTimelineMetrics).toHaveBeenNthCalledWith(
        2,
        {
          metricName: SigninMetricName.Registration,
          metricValue: 1,
          createdAt,
          formId: 'form-1'
        },
        session
      )
    })

    it('adds only new enabled forms to snapshot totals', async () => {
      const reportingDate = new Date('2026-05-01T10:00:00.000Z')
      jest
        .mocked(getFunctionalAreaMetricFromPreviousDay)
        // @ts-expect-error - partial mock of data
        .mockResolvedValueOnce({
          metricValue: 4,
          metricContext: {
            formIds: ['form-2', 'form-10', 'form-11', 'form-12']
          }
        })
      jest.mocked(getAuditRecordsOfType).mockReturnValue(
        createAuditCursor([
          {
            type: AuditEventMessageType.FORM_OPTION_UPDATED,
            data: {
              formId: 'form-1',
              changes: { new: { allowCopy: true } }
            }
          },
          {
            type: AuditEventMessageType.FORM_OPTION_UPDATED,
            data: {
              formId: 'form-1',
              changes: { new: { allowCopy: true } }
            }
          },
          {
            type: AuditEventMessageType.FORM_OPTION_UPDATED,
            data: {
              formId: 'form-2',
              changes: { new: { allowCopy: false } }
            }
          },
          {
            type: AuditEventMessageType.IDENTITY_REGISTRATION,
            data: { formId: 'form-3' }
          },
          {
            type: AuditEventMessageType.FORM_OPTION_UPDATED,
            data: {
              formId: 'form-12',
              changes: { new: { allowCopy: false } }
            }
          },
          {
            type: AuditEventMessageType.IDENTITY_REGISTRATION,
            data: { userId: 'user-1' }
          }
        ])
      )

      await collectFunctionalAreaMetricsFromAuditByType(
        AuditEventMessageType.FORM_OPTION_UPDATED,
        CopyAnswersMetricName.CopyAnswersForm,
        reportingDate,
        session
      )

      expect(getFunctionalAreaMetricFromPreviousDay).toHaveBeenCalledWith(
        new Date('2026-04-30T10:00:00.000Z'),
        CopyAnswersMetricName.CopyAnswersForm,
        session
      )
      expect(saveFunctionalAreaTimelineMetrics).toHaveBeenCalledWith(
        {
          type: FormMetricType.TimelineMetric,
          metricName: CopyAnswersMetricName.CopyAnswersForm,
          metricValue: 3,
          metricContext: { formIds: ['form-10', 'form-11', 'form-1'] },
          createdAt: reportingDate
        },
        session
      )
    })
  })

  describe('recalcFunctionalAreaMetrics', () => {
    it('counts copy page events per form for the last 7 days, last 30 days and all time', async () => {
      const metricName = CopyPageMetricName.CopyPage
      const cursor = /** @type {FindCursor<WithId<FormTimelineMetric>>} */ (
        /** @type {unknown} */ (
          createAsyncIterator([
            {
              metricName,
              formId: 'form-a',
              metricValue: 1,
              createdAt: new Date('2026-03-01T10:00:00Z')
            },
            {
              metricName,
              formId: 'form-a',
              metricValue: 1,
              createdAt: new Date('2026-04-20T10:00:00Z')
            },
            {
              metricName,
              formId: 'form-b',
              metricValue: 1,
              createdAt: new Date('2026-05-08T10:00:00Z')
            },
            {
              metricName,
              formId: 'form-a',
              metricValue: 1,
              createdAt: new Date('2026-05-09T10:00:00Z')
            }
          ])
        )
      )
      jest.mocked(getAllTimelineMetrics).mockReturnValue(cursor)

      const totals = await recalcFunctionalAreaMetrics(
        new Date('2026-05-10T12:00:00.000Z'),
        FunctionalAreaType.CopyPage,
        Object.values(CopyPageMetricName),
        session
      )

      expect(totals.last7Days?.[metricName]).toEqual({
        count: 2,
        countsPerForm: { 'form-a': 1, 'form-b': 1 }
      })
      expect(totals.last30Days?.[metricName]).toEqual({
        count: 3,
        countsPerForm: { 'form-a': 2, 'form-b': 1 }
      })
      expect(totals.allTime?.[metricName]).toEqual({
        count: 4,
        countsPerForm: { 'form-a': 3, 'form-b': 1 }
      })
    })

    it('counts copy form events per form for the last 7 days, last 30 days and all time', async () => {
      const metricName = CopyFormMetricName.CopyForm
      const cursor = /** @type {FindCursor<WithId<FormTimelineMetric>>} */ (
        /** @type {unknown} */ (
          createAsyncIterator([
            {
              metricName,
              formId: 'form-a',
              metricValue: 1,
              createdAt: new Date('2026-03-01T10:00:00Z')
            },
            {
              metricName,
              formId: 'form-b',
              metricValue: 1,
              createdAt: new Date('2026-04-20T10:00:00Z')
            },
            {
              metricName,
              formId: 'form-a',
              metricValue: 1,
              createdAt: new Date('2026-05-09T10:00:00Z')
            }
          ])
        )
      )
      jest.mocked(getAllTimelineMetrics).mockReturnValue(cursor)

      const totals = await recalcFunctionalAreaMetrics(
        new Date('2026-05-10T12:00:00.000Z'),
        FunctionalAreaType.CopyForm,
        Object.values(CopyFormMetricName),
        session
      )

      expect(getAllTimelineMetrics).toHaveBeenCalledWith(
        {
          metricName: { $in: Object.values(CopyFormMetricName) },
          language: { $exists: false }
        },
        session
      )
      expect(totals.area).toBe(FunctionalAreaType.CopyForm)
      expect(totals.last7Days?.[metricName]).toEqual({
        count: 1,
        countsPerForm: { 'form-a': 1 }
      })
      expect(totals.last30Days?.[metricName]).toEqual({
        count: 2,
        countsPerForm: { 'form-a': 1, 'form-b': 1 }
      })
      expect(totals.allTime?.[metricName]).toEqual({
        count: 3,
        countsPerForm: { 'form-a': 2, 'form-b': 1 }
      })
      expect(totals.liveSubmissions).toEqual({})
      expect(totals.draftSubmissions).toEqual({})
    })

    it('splits copy form counts per form by source form status', async () => {
      const metricName = CopyFormMetricName.CopyForm
      const cursor = /** @type {FindCursor<WithId<FormTimelineMetric>>} */ (
        /** @type {unknown} */ (
          createAsyncIterator([
            {
              metricName,
              formId: 'form-a',
              formStatus: FormStatus.Live,
              metricValue: 1,
              createdAt: new Date('2026-03-01T10:00:00Z')
            },
            {
              metricName,
              formId: 'form-a',
              formStatus: FormStatus.Draft,
              metricValue: 1,
              createdAt: new Date('2026-05-08T10:00:00Z')
            },
            {
              metricName,
              formId: 'form-a',
              formStatus: FormStatus.Live,
              metricValue: 1,
              createdAt: new Date('2026-05-09T10:00:00Z')
            },
            {
              metricName,
              formId: 'form-b',
              formStatus: FormStatus.Live,
              metricValue: 1,
              createdAt: new Date('2026-05-09T11:00:00Z')
            }
          ])
        )
      )
      jest.mocked(getAllTimelineMetrics).mockReturnValue(cursor)

      const totals = await recalcFunctionalAreaMetrics(
        new Date('2026-05-10T12:00:00.000Z'),
        FunctionalAreaType.CopyForm,
        Object.values(CopyFormMetricName),
        session
      )

      expect(totals.last7Days?.[metricName]).toEqual({
        count: 3,
        countsPerForm: { 'form-a': 2, 'form-b': 1 },
        countsPerFormStatus: {
          'form-a': { [FormStatus.Draft]: 1, [FormStatus.Live]: 1 },
          'form-b': { [FormStatus.Live]: 1 }
        }
      })
      expect(totals.allTime?.[metricName]).toEqual({
        count: 4,
        countsPerForm: { 'form-a': 3, 'form-b': 1 },
        countsPerFormStatus: {
          'form-a': { [FormStatus.Draft]: 1, [FormStatus.Live]: 2 },
          'form-b': { [FormStatus.Live]: 1 }
        }
      })
    })

    it('does not add per-form counts for metrics that are not counted per form', async () => {
      const cursor = /** @type {FindCursor<WithId<FormTimelineMetric>>} */ (
        /** @type {unknown} */ (
          createAsyncIterator([
            {
              metricName: SigninMetricName.Registration,
              metricValue: 1,
              createdAt: new Date('2026-05-08T10:00:00.000Z')
            }
          ])
        )
      )
      jest.mocked(getAllTimelineMetrics).mockReturnValue(cursor)

      const totals = await recalcFunctionalAreaMetrics(
        new Date('2026-05-10T12:00:00.000Z'),
        FunctionalAreaType.Signin,
        Object.values(SigninMetricName),
        session
      )

      expect(totals.last7Days?.[SigninMetricName.Registration]).toEqual({
        count: 1
      })
    })

    it('uses the latest snapshot in each period even when metrics arrive out of order', async () => {
      const metricName = CopyAnswersMetricName.CopyAnswersForm
      const cursor = createAsyncIterator([
        {
          metricName,
          metricValue: 9,
          createdAt: new Date('2026-05-08T10:00:00Z')
        },
        {
          metricName,
          metricValue: 3,
          createdAt: new Date('2026-05-01T10:00:00Z')
        },
        {
          metricName,
          metricValue: 5,
          createdAt: new Date('2026-05-05T10:00:00Z')
        }
      ])
      jest
        .mocked(getAllTimelineMetrics)
        // @ts-expect-error - async iterator mock for a Mongo cursor
        .mockReturnValue(cursor)

      const totals = await recalcFunctionalAreaMetrics(
        new Date('2026-05-10T12:00:00.000Z'),
        FunctionalAreaType.CopyAnswers,
        Object.values(CopyAnswersMetricName),
        session
      )

      expect(cursor.sort).toHaveBeenCalledWith({ createdAt: 1 })
      expect(totals.last7Days?.[metricName]).toEqual({ count: 9 })
      expect(totals.prev7Days?.[metricName]).toEqual({ count: 3 })
      expect(totals.last30Days?.[metricName]).toEqual({ count: 9 })
      expect(totals.allTime?.[metricName]).toEqual({ count: 9 })
    })

    it('aggregates sign-in events, including metrics without a form status', async () => {
      const metrics = [
        {
          metricName: SigninMetricName.SuccessfulAuthentication,
          metricValue: 2,
          createdAt: new Date('2026-05-08T10:00:00.000Z')
        },
        {
          metricName: SigninMetricName.Registration,
          metricValue: 3,
          createdAt: new Date('2026-05-01T10:00:00.000Z')
        }
      ]
      jest
        .mocked(getAllTimelineMetrics)
        // @ts-expect-error - async iterator mock for a Mongo cursor
        .mockReturnValue(createAsyncIterator(metrics))

      const totals = await recalcFunctionalAreaMetrics(
        new Date('2026-05-10T12:00:00.000Z'),
        FunctionalAreaType.Signin,
        Object.values(SigninMetricName),
        session
      )

      expect(getAllTimelineMetrics).toHaveBeenCalledWith(
        {
          metricName: { $in: Object.values(SigninMetricName) },
          language: { $exists: false }
        },
        session
      )
      expect(totals).toMatchObject({
        area: FunctionalAreaType.Signin,
        earliestDate: new Date('2026-05-01T10:00:00.000Z'),
        last7Days: {
          [SigninMetricName.SuccessfulAuthentication]: { count: 2 }
        },
        prev7Days: {
          [SigninMetricName.Registration]: { count: 3 }
        },
        last30Days: {
          [SigninMetricName.SuccessfulAuthentication]: { count: 2 },
          [SigninMetricName.Registration]: { count: 3 }
        },
        allTime: {
          [SigninMetricName.SuccessfulAuthentication]: { count: 2 },
          [SigninMetricName.Registration]: { count: 3 }
        }
      })
    })

    it('aggregates Copy Answers submissions by form and status for the overview', async () => {
      const metrics =
        /** @type {(FunctionalAreaTimelineMetric & Pick<FormTimelineMetric, 'formId' | 'formStatus'>)[]} */ ([
          {
            type: FormMetricType.TimelineMetric,
            metricName: CopyAnswersMetricName.CopyAnswersSubmission,
            formId: 'form-1',
            formStatus: FormStatus.Live,
            metricValue: 4,
            createdAt: new Date('2026-05-09T10:00:00.000Z')
          },
          {
            type: FormMetricType.TimelineMetric,
            metricName: CopyAnswersMetricName.CopyAnswersSubmission,
            formId: 'form-1',
            formStatus: FormStatus.Live,
            metricValue: 2,
            createdAt: new Date('2026-05-08T10:00:00.000Z')
          },
          {
            type: FormMetricType.TimelineMetric,
            metricName: CopyAnswersMetricName.CopyAnswersSubmission,
            formId: 'form-1',
            formStatus: FormStatus.Draft,
            metricValue: 3,
            createdAt: new Date('2026-05-08T10:00:00.000Z')
          },
          {
            type: FormMetricType.TimelineMetric,
            metricName: CopyAnswersMetricName.CopyAnswersSubmission,
            formId: 'form-2',
            formStatus: FormStatus.Live,
            metricValue: 5,
            createdAt: new Date('2026-05-08T10:00:00.000Z')
          },
          {
            type: FormMetricType.TimelineMetric,
            metricName: CopyAnswersMetricName.CopyAnswersForm,
            formId: 'form-1',
            formStatus: FormStatus.Live,
            metricValue: 1,
            createdAt: new Date('2026-05-09T10:00:00.000Z')
          }
        ])
      jest
        .mocked(getAllTimelineMetrics)
        // @ts-expect-error - async iterator mock for a Mongo cursor
        .mockReturnValue(createAsyncIterator(metrics))

      const totals = await recalcFunctionalAreaMetrics(
        new Date('2026-05-10T12:00:00.000Z'),
        FunctionalAreaType.CopyAnswers,
        Object.values(CopyAnswersMetricName),
        session
      )

      expect(getAllTimelineMetrics).toHaveBeenCalledWith(
        {
          metricName: { $in: Object.values(CopyAnswersMetricName) },
          language: { $exists: false }
        },
        session
      )
      expect(totals).toMatchObject({
        area: FunctionalAreaType.CopyAnswers,
        liveSubmissions: { 'form-1': 6, 'form-2': 5 },
        draftSubmissions: { 'form-1': 3 },
        last7Days: {
          [CopyAnswersMetricName.CopyAnswersSubmission]: { count: 11 },
          [CopyAnswersMetricName.CopyAnswersForm]: { count: 1 }
        },
        allTime: {
          [CopyAnswersMetricName.CopyAnswersSubmission]: { count: 11 },
          [CopyAnswersMetricName.CopyAnswersForm]: { count: 1 }
        }
      })

      /** @type {Pick<FormOverviewMetric, 'type' | 'featureMetrics' | 'submissionsCount' | 'updatedAt'>} */
      const baseOverview = {
        type: FormMetricType.OverviewMetric,
        featureMetrics: { features: new Map() },
        submissionsCount: 0,
        updatedAt: new Date('2026-05-10T12:00:00.000Z')
      }
      /** @type {FormOverviewMetric[]} */
      const overview = [
        {
          ...baseOverview,
          formId: 'form-1',
          formStatus: FormStatus.Live,
          summaryMetrics: { name: 'Form 1' }
        },
        {
          ...baseOverview,
          formId: 'form-1',
          formStatus: FormStatus.Draft,
          summaryMetrics: { name: 'Form 1' }
        },
        {
          ...baseOverview,
          formId: 'form-2',
          formStatus: FormStatus.Live,
          summaryMetrics: { name: 'Form 2' }
        },
        {
          ...baseOverview,
          formId: 'form-3',
          formStatus: FormStatus.Live,
          summaryMetrics: { name: 'Form 3' }
        }
      ]
      expect(
        applySubmissionCountsForFunctionalArea({ overview, totals }).map(
          ({ submissionsCount }) => submissionsCount
        )
      ).toEqual([6, 3, 5, 0])
    })

    it('uses the fallback earliest date when there are no functional-area metrics', async () => {
      jest
        .mocked(getAllTimelineMetrics)
        // @ts-expect-error - async iterator mock for a Mongo cursor
        .mockReturnValue(createAsyncIterator([]))

      const totals = await recalcFunctionalAreaMetrics(
        new Date('2026-05-10T12:00:00.000Z'),
        FunctionalAreaType.CopyAnswers,
        Object.values(CopyAnswersMetricName),
        session
      )

      expect(totals.earliestDate).toEqual(new Date('2025-12-01'))
      expect(totals.area).toBe(FunctionalAreaType.CopyAnswers)
    })
  })

  describe('applySubmissionCountsForFunctionalArea', () => {
    it('selects live or draft submission counts based on form status and defaults to zero', () => {
      // @ts-expect-error - repository documents serialize feature maps as objects
      const overview = /** @type {FormOverviewMetric[]} */ ([
        {
          type: FormMetricType.OverviewMetric,
          formId: 'live-form',
          formStatus: FormStatus.Live,
          summaryMetrics: { name: 'Live form' },
          featureMetrics: { features: {} },
          submissionsCount: 0,
          updatedAt: new Date('2026-05-01T10:00:00.000Z')
        },
        {
          type: FormMetricType.OverviewMetric,
          formId: 'draft-form',
          formStatus: FormStatus.Draft,
          summaryMetrics: { name: 'Draft form' },
          featureMetrics: { features: {} },
          submissionsCount: 0,
          updatedAt: new Date('2026-05-01T10:00:00.000Z')
        },
        {
          type: FormMetricType.OverviewMetric,
          formId: 'other-form',
          formStatus: FormStatus.Live,
          summaryMetrics: { name: 'Other form' },
          featureMetrics: { features: {} },
          submissionsCount: 0,
          updatedAt: new Date('2026-05-01T10:00:00.000Z')
        }
      ])
      const totals = /** @type {FunctionalAreaTotalsMetric} */ ({
        type: FormMetricType.FunctionalAreaTotalsMetric,
        area: FunctionalAreaType.CopyAnswers,
        earliestDate: new Date('2025-12-01'),
        updatedAt: new Date('2026-05-01T10:00:00.000Z'),
        liveSubmissions: { 'live-form': 5 },
        draftSubmissions: { 'draft-form': 2 }
      })

      expect(
        applySubmissionCountsForFunctionalArea({ overview, totals })
      ).toEqual([
        {
          featureMetrics: overview[0].featureMetrics,
          summaryMetrics: overview[0].summaryMetrics,
          formId: 'live-form',
          formName: 'Live form',
          formStatus: FormStatus.Live,
          submissionsCount: 5
        },
        {
          featureMetrics: overview[1].featureMetrics,
          summaryMetrics: overview[1].summaryMetrics,
          formId: 'draft-form',
          formName: 'Draft form',
          formStatus: FormStatus.Draft,
          submissionsCount: 2
        },
        {
          featureMetrics: overview[2].featureMetrics,
          summaryMetrics: overview[2].summaryMetrics,
          formId: 'other-form',
          formName: 'Other form',
          formStatus: FormStatus.Live,
          submissionsCount: 0
        }
      ])
    })
  })

  describe('getMetricFormId', () => {
    const auditRecord = /** @type {AuditRecordInput} */ (
      /** @type {unknown} */ ({
        data: { formId: 'new-form', sourceFormId: 'source-form' }
      })
    )

    it('uses the form id by default', () => {
      expect(getMetricFormId(CopyPageMetricName.CopyPage, auditRecord)).toBe(
        'new-form'
      )
    })

    it('uses the source form id for copy form', () => {
      expect(getMetricFormId(CopyFormMetricName.CopyForm, auditRecord)).toBe(
        'source-form'
      )
    })

    it('returns undefined when the audit record has no data', () => {
      const noData = /** @type {AuditRecordInput} */ (
        /** @type {unknown} */ ({})
      )
      expect(
        getMetricFormId(CopyFormMetricName.CopyForm, noData)
      ).toBeUndefined()
    })
  })

  describe('getMetricFormStatus', () => {
    /**
     * @param {object} data
     */
    const toAuditRecord = (data) =>
      /** @type {AuditRecordInput} */ (/** @type {unknown} */ ({ data }))

    it('uses the source form status for copy form', () => {
      expect(
        getMetricFormStatus(
          CopyFormMetricName.CopyForm,
          toAuditRecord({ sourceStatus: FormStatus.Live })
        )
      ).toBe(FormStatus.Live)
    })

    it('returns undefined for metrics without a status property', () => {
      expect(
        getMetricFormStatus(
          CopyPageMetricName.CopyPage,
          toAuditRecord({ sourceStatus: FormStatus.Live })
        )
      ).toBeUndefined()
    })

    it('returns undefined when the status is missing or not a form status', () => {
      expect(
        getMetricFormStatus(CopyFormMetricName.CopyForm, toAuditRecord({}))
      ).toBeUndefined()
      expect(
        getMetricFormStatus(
          CopyFormMetricName.CopyForm,
          toAuditRecord({ sourceStatus: 'archived' })
        )
      ).toBeUndefined()
    })
  })

  describe('isCountedPerForm', () => {
    it('is true for copy page and copy form, and false for other metrics', () => {
      expect(isCountedPerForm(CopyPageMetricName.CopyPage)).toBe(true)
      expect(isCountedPerForm(CopyFormMetricName.CopyForm)).toBe(true)
      expect(isCountedPerForm(SigninMetricName.Registration)).toBe(false)
    })
  })

  describe('updateMetricTotal per-form counts', () => {
    it('does not add per-form counts for a metric without a form id', () => {
      /** @type {Record<string, { count?: number, countsPerForm?: Record<string, number> }>} */
      const period = {}
      updateMetricTotal(
        /** @type {FormTimelineMetric} */ (
          /** @type {unknown} */ ({
            metricName: CopyPageMetricName.CopyPage,
            metricValue: 1
          })
        ),
        period
      )
      expect(period).toEqual({ [CopyPageMetricName.CopyPage]: { count: 1 } })
    })
  })

  describe('generateFunctionalAreaReport', () => {
    const totals = /** @type {FunctionalAreaTotalsMetric} */ ({
      type: FormMetricType.FunctionalAreaTotalsMetric,
      area: FunctionalAreaType.CopyAnswers,
      earliestDate: new Date('2025-12-01'),
      updatedAt: new Date('2026-05-01T10:00:00.000Z'),
      liveSubmissions: { 'copy-form': 3 },
      draftSubmissions: {}
    })

    it('filters overview forms to the selected functional area and adds submission counts', async () => {
      const overview = [
        {
          formId: 'copy-form',
          formStatus: FormStatus.Live,
          summaryMetrics: { name: 'Copy form' },
          featureMetrics: { features: { 'Copy answers': true } }
        },
        {
          formId: 'signin-form',
          formStatus: FormStatus.Live,
          summaryMetrics: { name: 'Sign-in form' },
          featureMetrics: { features: { 'no-metric-required': true } }
        }
      ]
      jest
        .mocked(getFunctionalAreaMetricTotals)
        // @ts-expect-error - mocked metric omits Mongo's _id
        .mockResolvedValue(totals)
      jest
        .mocked(getAllOverviewMetrics)
        // @ts-expect-error - minimal cursor mock
        .mockReturnValue({ toArray: jest.fn().mockResolvedValue(overview) })

      const report = await generateFunctionalAreaReport(
        FunctionalAreaType.CopyAnswers
      )

      expect(getFunctionalAreaMetricTotals).toHaveBeenCalledWith(
        FunctionalAreaType.CopyAnswers,
        session
      )
      expect(getAllOverviewMetrics).toHaveBeenCalledWith({}, session)
      expect(report).toEqual({
        totals,
        overview: [
          {
            featureMetrics: overview[0].featureMetrics,
            summaryMetrics: overview[0].summaryMetrics,
            formId: 'copy-form',
            formName: 'Copy form',
            formStatus: FormStatus.Live,
            submissionsCount: 3
          }
        ]
      })
      expect(session.endSession).toHaveBeenCalled()
    })

    it('returns copy page counts per form under each period of the totals', async () => {
      const overview = [
        {
          formId: 'form-a',
          formStatus: FormStatus.Live,
          summaryMetrics: { name: 'Form A' },
          featureMetrics: { features: {} }
        },
        {
          formId: 'form-b',
          formStatus: FormStatus.Draft,
          summaryMetrics: { name: 'Form B' },
          featureMetrics: { features: {} }
        }
      ]
      const copyPage = CopyPageMetricName.CopyPage
      const storedTotals = /** @type {WithId<FunctionalAreaTotalsMetric>} */ (
        /** @type {unknown} */ ({
          _id: new ObjectId(),
          type: FormMetricType.FunctionalAreaTotalsMetric,
          area: FunctionalAreaType.CopyPage,
          earliestDate: new Date('2025-12-01'),
          updatedAt: new Date('2026-05-01T10:00:00.000Z'),
          last7Days: {
            [copyPage]: { count: 1, countsPerForm: { 'form-b': 1 } }
          },
          prev7Days: {},
          last30Days: {
            [copyPage]: {
              count: 3,
              countsPerForm: { 'form-a': 1, 'form-b': 2 }
            }
          },
          allTime: {
            [copyPage]: {
              count: 8,
              countsPerForm: { 'form-a': 5, 'form-b': 2, 'form-deleted': 1 }
            }
          },
          liveSubmissions: {},
          draftSubmissions: {}
        })
      )
      jest.mocked(getFunctionalAreaMetricTotals).mockResolvedValue(storedTotals)
      jest
        .mocked(getAllOverviewMetrics)
        // @ts-expect-error - minimal cursor mock
        .mockReturnValue({ toArray: jest.fn().mockResolvedValue(overview) })

      const report = await generateFunctionalAreaReport(
        FunctionalAreaType.CopyPage
      )

      expect(report).toEqual({
        totals: storedTotals,
        overview: [
          {
            featureMetrics: overview[0].featureMetrics,
            summaryMetrics: overview[0].summaryMetrics,
            formId: 'form-a',
            formName: 'Form A',
            formStatus: FormStatus.Live,
            submissionsCount: 0
          },
          {
            featureMetrics: overview[1].featureMetrics,
            summaryMetrics: overview[1].summaryMetrics,
            formId: 'form-b',
            formName: 'Form B',
            formStatus: FormStatus.Draft,
            submissionsCount: 0
          }
        ]
      })
      expect(report).not.toHaveProperty('formCounts')
      expect(report.totals.last30Days?.[copyPage].countsPerForm).toEqual({
        'form-a': 1,
        'form-b': 2
      })
    })

    it('includes copy page forms not used in any period and keeps one record per form', async () => {
      const overview = [
        {
          formId: 'form-a',
          formStatus: FormStatus.Draft,
          summaryMetrics: { name: 'Form A (draft)' },
          featureMetrics: { features: {} }
        },
        {
          formId: 'form-a',
          formStatus: FormStatus.Live,
          summaryMetrics: { name: 'Form A (live)' },
          featureMetrics: { features: {} }
        },
        {
          formId: 'form-unused',
          formStatus: FormStatus.Live,
          summaryMetrics: { name: 'Unused form' },
          featureMetrics: { features: { 'Copy page': true } }
        }
      ]
      const storedTotals = /** @type {WithId<FunctionalAreaTotalsMetric>} */ (
        /** @type {unknown} */ ({
          _id: new ObjectId(),
          type: FormMetricType.FunctionalAreaTotalsMetric,
          area: FunctionalAreaType.CopyPage,
          earliestDate: new Date('2025-12-01'),
          updatedAt: new Date('2026-05-01T10:00:00.000Z'),
          allTime: {
            [CopyPageMetricName.CopyPage]: {
              count: 2,
              countsPerForm: { 'form-a': 2 }
            }
          }
        })
      )
      jest.mocked(getFunctionalAreaMetricTotals).mockResolvedValue(storedTotals)
      jest
        .mocked(getAllOverviewMetrics)
        // @ts-expect-error - minimal cursor mock
        .mockReturnValue({ toArray: jest.fn().mockResolvedValue(overview) })

      const report = await generateFunctionalAreaReport(
        FunctionalAreaType.CopyPage
      )

      expect(report.overview).toHaveLength(1)
      expect(report.overview[0]).toMatchObject({
        formId: 'form-a',
        formName: 'Form A (draft)',
        formStatus: FormStatus.Draft
      })
    })

    it('returns no copy page forms when there are no copy page counts', async () => {
      jest
        .mocked(getFunctionalAreaMetricTotals)
        // @ts-expect-error - mocked metric omits Mongo's _id
        .mockResolvedValue({ ...totals, area: FunctionalAreaType.CopyPage })
      jest
        .mocked(getAllOverviewMetrics)
        // @ts-expect-error - minimal cursor mock
        .mockReturnValue({
          toArray: jest.fn().mockResolvedValue([
            {
              formId: 'copy-form',
              formStatus: FormStatus.Live,
              summaryMetrics: { name: 'Copy form' },
              featureMetrics: { features: {} }
            }
          ])
        })

      const report = await generateFunctionalAreaReport(
        FunctionalAreaType.CopyPage
      )

      expect(report.overview).toEqual([])
    })

    it('selects copy form forms from the copy form counts only', async () => {
      const overview = [
        {
          formId: 'form-copied',
          formStatus: FormStatus.Draft,
          summaryMetrics: { name: 'Copied form' },
          featureMetrics: { features: {} }
        },
        {
          formId: 'form-page-copied',
          formStatus: FormStatus.Live,
          summaryMetrics: { name: 'Page copied form' },
          featureMetrics: { features: {} }
        },
        {
          formId: 'form-feature-only',
          formStatus: FormStatus.Live,
          summaryMetrics: { name: 'Feature only form' },
          featureMetrics: { features: { 'Copy form': true } }
        }
      ]
      const storedTotals = /** @type {WithId<FunctionalAreaTotalsMetric>} */ (
        /** @type {unknown} */ ({
          _id: new ObjectId(),
          type: FormMetricType.FunctionalAreaTotalsMetric,
          area: FunctionalAreaType.CopyForm,
          earliestDate: new Date('2025-12-01'),
          updatedAt: new Date('2026-05-01T10:00:00.000Z'),
          allTime: {
            [CopyFormMetricName.CopyForm]: {
              count: 1,
              countsPerForm: { 'form-copied': 1 }
            },
            [CopyPageMetricName.CopyPage]: {
              count: 4,
              countsPerForm: { 'form-page-copied': 4 }
            }
          },
          liveSubmissions: {},
          draftSubmissions: {}
        })
      )
      jest.mocked(getFunctionalAreaMetricTotals).mockResolvedValue(storedTotals)
      jest
        .mocked(getAllOverviewMetrics)
        // @ts-expect-error - minimal cursor mock
        .mockReturnValue({ toArray: jest.fn().mockResolvedValue(overview) })

      const report = await generateFunctionalAreaReport(
        FunctionalAreaType.CopyForm
      )

      expect(getFunctionalAreaMetricTotals).toHaveBeenCalledWith(
        FunctionalAreaType.CopyForm,
        session
      )
      expect(report).toEqual({
        totals: storedTotals,
        overview: [
          {
            featureMetrics: overview[0].featureMetrics,
            summaryMetrics: overview[0].summaryMetrics,
            formId: 'form-copied',
            formName: 'Copied form',
            formStatus: FormStatus.Draft,
            submissionsCount: 0
          }
        ]
      })
    })

    it('returns empty copy form totals and no forms when nothing has been stored', async () => {
      jest.mocked(getFunctionalAreaMetricTotals).mockResolvedValue(null)
      jest
        .mocked(getAllOverviewMetrics)
        // @ts-expect-error - minimal cursor mock
        .mockReturnValue({
          toArray: jest.fn().mockResolvedValue([
            {
              formId: 'form-a',
              formStatus: FormStatus.Live,
              summaryMetrics: { name: 'Form A' },
              featureMetrics: { features: {} }
            }
          ])
        })

      const report = await generateFunctionalAreaReport(
        FunctionalAreaType.CopyForm
      )

      expect(report.totals).toMatchObject({
        type: FormMetricType.FunctionalAreaTotalsMetric,
        area: FunctionalAreaType.CopyForm
      })
      expect(report.overview).toEqual([])
      expect(session.endSession).toHaveBeenCalled()
    })

    it('ends the session when loading functional-area totals fails', async () => {
      const error = new Error('Failed to read totals')
      jest.mocked(getFunctionalAreaMetricTotals).mockRejectedValue(error)

      await expect(
        generateFunctionalAreaReport(FunctionalAreaType.Signin)
      ).rejects.toThrow(error)

      expect(session.endSession).toHaveBeenCalled()
    })
  })
})

/**
 * @import { FindCursor, WithId } from 'mongodb'
 * @import { AuditRecordInput } from '@defra/forms-model'
 * @import { FormOverviewMetric, FormTimelineMetric, FormTotalsMetric, FunctionalAreaTimelineMetric, FunctionalAreaTotalsMetric } from '@defra/forms-model'
 */
