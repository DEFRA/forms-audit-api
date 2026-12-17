import {
  AuditEventMessageType,
  FormMetricName,
  FormStatus
} from '@defra/forms-model'
import { differenceInDays, subDays } from 'date-fns'

import { config } from '~/src/config/index.js'
import { getAuditRecordsOfType } from '~/src/repositories/audit-record-repository.js'
import {
  getFirstDraft,
  getLanguageFilter,
  isFirstPublish
} from '~/src/repositories/metrics-repository-helper.js'
import {
  deleteFormOverviewMetrics,
  getNumberOfFormsInDraft,
  saveFormOverviewMetrics,
  saveFormTimelineMetrics
} from '~/src/repositories/metrics-repository.js'
import {
  getJsonFromManager,
  getJsonFromSubmissions
} from '~/src/service/metrics-call-wrapper.js'

const managerUrl = config.get('managerUrl')

const METRICS_FORM_BATCH_SIZE = 20

/**
 * Collect overview metrics
 * @param {ClientSession} session
 */
export async function collectManagerOverviewMetrics(session) {
  await deleteFormOverviewMetrics(session)

  const languageCapableForms = {
    draftIds: /** @type {Set<string>} */ (new Set()),
    liveIds: /** @type {Set<string>} */ (new Set())
  }

  // Batch up requests into pages (say 20 forms at a time) to ensure the
  // API calls to forms-manager never take over 1 second to process (over 1 second response triggers an alert)
  let currentPage = 0
  let pageInfo
  do {
    currentPage++
    pageInfo = await processMetricsBatch(
      currentPage,
      METRICS_FORM_BATCH_SIZE,
      session
    )
    pageInfo.data.forEach((row) => {
      if (row.draft?.language) {
        languageCapableForms.draftIds.add(row.draft.formId)
      }
      if (row.live?.language) {
        languageCapableForms.liveIds.add(row.live.formId)
      }
    })
  } while (pageInfo.totalItems > currentPage * METRICS_FORM_BATCH_SIZE)

  return languageCapableForms
}

/**
 * @param {number} page
 * @param {number} perPage
 * @param {ClientSession} session
 */
async function processMetricsBatch(page, perPage, session) {
  const metricsData = await getOverviewMetricsForForms(page, perPage)

  for (const { draft, live } of metricsData.data) {
    if (draft) {
      await saveFormOverviewMetrics(
        draft.formId,
        FormStatus.Draft,
        draft,
        session
      )
    }
    if (live) {
      await saveFormOverviewMetrics(live.formId, FormStatus.Live, live, session)
    }
  }

  return metricsData
}

/**
 * @param {number} page
 * @param {number} perPage
 */
export async function getOverviewMetricsForForms(page, perPage) {
  const requestUrl = new URL(
    `${managerUrl}/report/overview?page=${page}&perPage=${perPage}`
  )

  const { body } = await getJsonFromManager(requestUrl)

  return /** @type {{ data: { draft: FormOverviewMetric | undefined, live: FormOverviewMetric | undefined}[], totalItems: number, filters: FilterOptions }} */ (
    body
  )
}

/**
 * Collect timeline metrics
 * @param {string} baseUrl
 * @param {Date} reportingDate
 * @param { string | undefined } language - optional to restrict records to only that language
 * @param {ClientSession} session
 */
export async function collectTimelineMetrics(
  baseUrl,
  reportingDate,
  language,
  session
) {
  const languageParam = language ? `&language=${language}` : ''
  const { body } = await getJsonFromSubmissions(
    new URL(
      `${baseUrl}/report/timeline?date=${reportingDate.toISOString()}${languageParam}`
    )
  )
  const metricsArray = /** @type {{ timeline: FormTimelineMetric[] }} */ (body)

  for (const metric of metricsArray.timeline) {
    if (language) {
      metric.language = language
    }
    await saveFormTimelineMetrics(metric.formId, metric, session)
  }
}

/**
 * Collect timeline metrics from audit events
 * @param {Date} reportingDate
 * @param { string | undefined } language - optional to restrict records to only that language
 * @param {{ draftIds?: Set<string>, liveIds?: Set<string>} | undefined } languageFormIds - optional list of form ids for restriction
 * @param {ClientSession} session
 */
export async function collectTimelineMetricsFromAudit(
  reportingDate,
  language,
  languageFormIds,
  session
) {
  const languageProp = getLanguageFilter(language)

  // Read 'forms in draft without a live form' so far from previous day
  let numOfFormsNotLive = await getNumberOfFormsInDraft(
    subDays(reportingDate, 1),
    language,
    session
  )

  // Draft created (for the first time)
  const firstCreatedCursor = getAuditRecordsOfType(
    AuditEventMessageType.FORM_CREATED,
    undefined,
    reportingDate,
    languageFormIds?.draftIds,
    session
  )
  for await (const created of firstCreatedCursor) {
    const metric = /** @type {FormTimelineMetric} */ ({
      formStatus: FormStatus.Draft,
      metricName: FormMetricName.NewFormsCreated,
      metricValue: 1,
      createdAt: created.createdAt,
      ...languageProp
    })
    await saveFormTimelineMetrics(created.entityId, metric, session)

    numOfFormsNotLive++
  }

  // Form published + time to publish
  const publishCursor = getAuditRecordsOfType(
    AuditEventMessageType.FORM_LIVE_CREATED_FROM_DRAFT,
    undefined,
    reportingDate,
    languageFormIds?.draftIds,
    session,
    { createdAt: 1 } // Sort earliest first in case the first publish (and subsequent published) occur on the same day
  )
  for await (const publish of publishCursor) {
    // Check if first publish
    const firstPublish =
      !languageFormIds || languageFormIds.liveIds?.has(publish.entityId)
        ? await isFirstPublish(publish.entityId, language, session)
        : undefined
    if (firstPublish) {
      // Time to first publish
      numOfFormsNotLive--

      const metricPublish = /** @type {FormTimelineMetric} */ ({
        formStatus: FormStatus.Live,
        metricName: FormMetricName.FormsFirstPublished,
        metricValue: 1,
        createdAt: publish.createdAt,
        ...languageProp
      })
      await saveFormTimelineMetrics(publish.entityId, metricPublish, session)

      const firstDraft =
        !languageFormIds || languageFormIds.draftIds?.has(publish.entityId)
          ? await getFirstDraft(publish.entityId, language, session)
          : undefined
      if (firstDraft) {
        const metricTimeToPublish = /** @type {FormTimelineMetric} */ ({
          formStatus: FormStatus.Live,
          metricName: FormMetricName.TimeToPublish,
          metricValue: differenceInDays(
            publish.createdAt,
            firstDraft.createdAt
          ),
          createdAt: publish.createdAt,
          ...languageProp
        })
        await saveFormTimelineMetrics(
          publish.entityId,
          metricTimeToPublish,
          session
        )
      }
    } else {
      const metricPublish = /** @type {FormTimelineMetric} */ ({
        formStatus: FormStatus.Live,
        metricName: FormMetricName.FormsRePublished,
        metricValue: 1,
        createdAt: publish.createdAt,
        ...languageProp
      })
      await saveFormTimelineMetrics(publish.entityId, metricPublish, session)
    }
  }

  const draftCount = /** @type {FormTimelineMetric} */ ({
    metricName: FormMetricName.FormsInDraft,
    metricValue: numOfFormsNotLive,
    formStatus: FormStatus.Draft,
    createdAt: reportingDate,
    ...languageProp
  })
  await saveFormTimelineMetrics('n/a', draftCount, session)
}

/**
 * @import { ClientSession } from 'mongodb'
 * @import { FilterOptions, FormOverviewMetric, FormTimelineMetric } from '@defra/forms-model'
 */
