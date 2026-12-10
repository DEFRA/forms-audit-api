import os from 'node:os'

import { MongoClient } from 'mongodb'

import { config } from '~/src/config/index.js'
import { secureContext } from '~/src/secure-context.js'

/**
 * @type {Db}
 */
export let db

/**
 * @type {MongoClient}
 */
export let client

export const AUDIT_RECORDS_COLLECTION_NAME = 'audit-records'
export const METRICS_COLLECTION_NAME = 'metrics'

/**
 * Connects to mongo database
 * @param {Logger} logger
 */
export async function prepareDb(logger) {
  const mongoUri = config.get('mongo.uri')
  const databaseName = config.get('mongo.databaseName')
  const isSecureContextEnabled = config.get('isSecureContextEnabled')

  logger.info('Setting up mongodb')

  client = await MongoClient.connect(
    mongoUri,
    /** @type {any} */ ({
      retryWrites: false,
      readPreference: 'primary',
      // Supply Node's os module rather than letting the driver load it with a
      // dynamic import(), which Jest's module sandbox cannot run
      runtimeAdapters: { os },
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- secureContext can be undefined in non-production
      ...(isSecureContextEnabled && secureContext && { secureContext })
    })
  )

  db = client.db(databaseName)

  // Ensure db indexes
  const coll = db.collection(AUDIT_RECORDS_COLLECTION_NAME)

  await coll.createIndex({ messageId: 1 }, { unique: true }, undefined)
  await coll.createIndex({ entityId: 1, createdAt: -1 })
  await coll.createIndex({ type: 1, createdAt: -1 })

  const coll2 = db.collection(METRICS_COLLECTION_NAME)

  await coll2.createIndex({ type: 1, formId: 1, metricName: 1, formStatus: 1 })
  await coll2.createIndex({ type: 1, metricName: 1, periodName: 1 })
  await coll2.createIndex({ type: 1, metricName: 1, createdAt: 1 })

  logger.info(`Mongodb connected to ${databaseName}`)

  return db
}

/**
 * @import { Db } from 'mongodb'
 * @import { Logger } from 'pino'
 */
