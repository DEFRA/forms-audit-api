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
 * @typedef {object} AuditCollectionContext
 * @property {Date} reportingDate - the day being collected
 * @property { string | undefined } language - optional to restrict records to only that language
 * @property { Partial<Pick<FormTimelineMetric, 'language'>> } languageProp - language property to add to each metric
 * @property {{ draftIds?: Set<string>, liveIds?: Set<string>} | undefined } languageFormIds - optional list of form ids for restriction
 * @property {ClientSession} session - the database session
 */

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
  /** @type {AuditCollectionContext} */
  const context = {
    reportingDate,
    language,
    languageProp: getLanguageFilter(language),
    languageFormIds,
    session
  }

  // Read 'forms in draft without a live form' so far from previous day
  const previousFormsNotLive = await getNumberOfFormsInDraft(
    subDays(reportingDate, 1),
    language,
    session
  )

  const formsCreated = await collectFormsCreatedMetrics(context)
  const formsFirstPublished = await collectFormsPublishedMetrics(context)

  await saveTimelineMetric(context, 'n/a', {
    metricName: FormMetricName.FormsInDraft,
    metricValue: previousFormsNotLive + formsCreated - formsFirstPublished,
    formStatus: FormStatus.Draft,
    createdAt: reportingDate
  })
}

/**
 * Saves a timeline metric, adding the language property from the context
 * @param {AuditCollectionContext} context
 * @param {string} formId
 * @param {Pick<FormTimelineMetric, 'formStatus' | 'metricName' | 'metricValue' | 'createdAt'>} metric
 */
async function saveTimelineMetric(context, formId, metric) {
  const fullMetric = /** @type {FormTimelineMetric} */ ({
    ...metric,
    ...context.languageProp
  })
  await saveFormTimelineMetrics(formId, fullMetric, context.session)
}

/**
 * Collects 'new forms created' metrics (drafts created for the first time)
 * @param {AuditCollectionContext} context
 * @returns {Promise<number>} the number of forms created
 */
async function collectFormsCreatedMetrics(context) {
  const cursor = getAuditRecordsOfType(
    AuditEventMessageType.FORM_CREATED,
    undefined,
    context.reportingDate,
    context.languageFormIds?.draftIds,
    context.session
  )

  let formsCreated = 0
  for await (const created of cursor) {
    await saveTimelineMetric(context, created.entityId, {
      formStatus: FormStatus.Draft,
      metricName: FormMetricName.NewFormsCreated,
      metricValue: 1,
      createdAt: created.createdAt
    })
    formsCreated++
  }
  return formsCreated
}

/**
 * Collects 'first published', 'time to publish' and 're-published' metrics
 * @param {AuditCollectionContext} context
 * @returns {Promise<number>} the number of forms published for the first time
 */
async function collectFormsPublishedMetrics(context) {
  const { language, languageFormIds, session } = context
  const cursor = getAuditRecordsOfType(
    AuditEventMessageType.FORM_LIVE_CREATED_FROM_DRAFT,
    undefined,
    context.reportingDate,
    languageFormIds?.draftIds,
    session,
    { createdAt: 1 } // Sort earliest first in case the first publish (and subsequent published) occur on the same day
  )

  let formsFirstPublished = 0
  for await (const publish of cursor) {
    const firstPublish =
      !languageFormIds || languageFormIds.liveIds?.has(publish.entityId)
        ? await isFirstPublish(publish.entityId, language, session)
        : undefined

    if (firstPublish) {
      await saveFirstPublishMetrics(context, publish)
      formsFirstPublished++
    } else {
      await saveTimelineMetric(context, publish.entityId, {
        formStatus: FormStatus.Live,
        metricName: FormMetricName.FormsRePublished,
        metricValue: 1,
        createdAt: publish.createdAt
      })
    }
  }
  return formsFirstPublished
}

/**
 * Saves the 'first published' metric, plus 'time to publish' if the first draft can be found
 * @param {AuditCollectionContext} context
 * @param {WithId<AuditRecordInput>} publish - the publish audit record
 */
async function saveFirstPublishMetrics(context, publish) {
  const { language, languageFormIds, session } = context

  await saveTimelineMetric(context, publish.entityId, {
    formStatus: FormStatus.Live,
    metricName: FormMetricName.FormsFirstPublished,
    metricValue: 1,
    createdAt: publish.createdAt
  })

  const firstDraft =
    !languageFormIds || languageFormIds.draftIds?.has(publish.entityId)
      ? await getFirstDraft(publish.entityId, language, session)
      : undefined

  if (firstDraft) {
    await saveTimelineMetric(context, publish.entityId, {
      formStatus: FormStatus.Live,
      metricName: FormMetricName.TimeToPublish,
      metricValue: differenceInDays(publish.createdAt, firstDraft.createdAt),
      createdAt: publish.createdAt
    })
  }
}

/**
 * @import { ClientSession, WithId } from 'mongodb'
 * @import { AuditRecordInput, FilterOptions, FormOverviewMetric, FormTimelineMetric } from '@defra/forms-model'
 */
