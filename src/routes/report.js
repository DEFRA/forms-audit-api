import { FormMetricName, FunctionalAreaType, Scopes } from '@defra/forms-model'
import Joi from 'joi'

import { WELSH } from '~/src/constants.js'
import { generateFunctionalAreaReport } from '~/src/service/metrics-functional-area.js'
import { runMetricsCollectionJob } from '~/src/service/metrics-job.js'
import {
  generateDrilldownReport,
  generateReport,
  generateReportForForm
} from '~/src/service/metrics-report.js'
import { generateSubmissionsReport } from '~/src/service/metrics-submissions.js'
import {
  EARLIEST_REPORT_DATE_AS_STRING,
  clearMetricsDatabase
} from '~/src/service/metrics.js'

const HTTP_OK = 200

const filteringSchema = Joi.object({
  searchText: Joi.string().optional(),
  status: Joi.array()
    .items(Joi.string().valid('draft', 'live'))
    .single()
    .optional(),
  org: Joi.array().items(Joi.string()).single().optional(),
  language: Joi.string().allow(WELSH).optional()
})

const paramSchema = Joi.object({
  formId: Joi.string().required()
})

const querySchema = Joi.object({
  language: Joi.string().allow(WELSH).optional()
})

const drilldownSchema = Joi.object({
  period: Joi.string().valid('last7Days', 'last30Days', 'allTime').required(),
  metricName: Joi.string()
    .valid(...Object.values(FormMetricName))
    .required(),
  language: Joi.string().allow(WELSH).optional()
})

export default [
  /**
   * @satisfies {ServerRoute}
   */
  ({
    method: 'GET',
    path: '/report',
    async handler(request, h) {
      const { query } = request
      const metrics = await generateReport(query)

      return h.response(metrics).code(HTTP_OK)
    },
    options: {
      auth: false,
      validate: {
        query: filteringSchema
      }
    }
  }),

  /**
   * @satisfies {ServerRoute< { Param: { formId: string }, Query: { language?: string } }>}
   */
  ({
    method: 'GET',
    path: '/report/{formId}',
    async handler(request, h) {
      const { params, query } = request
      const metrics = await generateReportForForm(params.formId, query.language)

      return h.response(metrics).code(HTTP_OK)
    },
    options: {
      auth: false,
      validate: {
        params: paramSchema,
        query: querySchema
      }
    }
  }),

  /**
   * @satisfies {ServerRoute< { Query: { earliestDate?: Date } }>}
   */
  ({
    method: 'GET',
    path: '/report-submissions',
    async handler(request, h) {
      const { earliestDate } = request.query
      const metrics = await generateSubmissionsReport(
        earliestDate ?? new Date(EARLIEST_REPORT_DATE_AS_STRING)
      )

      return h.response(metrics).code(HTTP_OK)
    },
    options: {
      auth: false,
      validate: {
        query: Joi.object({
          earliestDate: Joi.date().optional()
        })
      }
    }
  }),

  /**
   * @satisfies {ServerRoute<{ Params: { period: string, metricName: FormMetricName, language?: string }, Query: { language?: string } }>}
   */
  ({
    method: 'GET',
    path: '/report/{period}/{metricName}/{language?}',
    async handler(request, h) {
      const { params } = request
      const metrics = await generateDrilldownReport(
        params.period,
        params.metricName,
        params.language
      )

      return h.response(metrics).code(HTTP_OK)
    },
    options: {
      auth: false,
      validate: {
        params: drilldownSchema,
        query: querySchema
      }
    }
  }),

  /**
   * @satisfies {ServerRoute<{ Params: { area: FunctionalAreaType } }>}
   */
  ({
    method: 'GET',
    path: '/report-functional-area/{area}',
    async handler(request, h) {
      const metrics = await generateFunctionalAreaReport(request.params.area)

      return h.response(metrics).code(HTTP_OK)
    },
    options: {
      auth: false,
      validate: {
        params: Joi.object({
          area: Joi.string()
            .valid(...Object.values(FunctionalAreaType))
            .required()
        })
      }
    }
  }),

  /**
   * @satisfies {ServerRoute}
   */
  ({
    method: 'POST',
    path: '/report/regenerate',
    async handler(_request, h) {
      await clearMetricsDatabase()
      // Fire-and-forget so UI doesn't timeout
      // eslint-disable-next-line no-void
      void runMetricsCollectionJob()
      return h.response({ message: 'success' }).code(HTTP_OK)
    },
    options: {
      auth: {
        scope: [`+${Scopes.DeadLetterQueues}`]
      }
    }
  })
]

/**
 * @import { ServerRoute } from '@hapi/hapi'
 */
