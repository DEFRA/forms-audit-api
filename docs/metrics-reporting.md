# Metrics Reporting (`/report`)

This document explains how the forms-audit-api collects, stores and serves form metrics, and how the `/report` family of endpoints turns raw data into the dashboard tiles and drilldowns.

## Overview

Metrics answer questions like "how many forms were created in the last 7 days?", "how long does it take to publish a form?", "how many submissions has form X had?" and "which forms have had pages copied?". The system is split into two concerns:

1. **Collection** – a scheduled job (`metrics-job.js` / `cron.js`) pulls data from `forms-manager`, `forms-submission` and this service's own audit event collection, then aggregates it into rolling time-window totals.
2. **Reporting** – the `/report*` routes read the pre-aggregated data back out, with little or no computation at request time.

Metrics fall into two families:

- **Form metrics** – about the lifecycle of forms themselves (created, published, submissions, time to publish). These have an "all languages" and a **Welsh-only** variant: every collection pass runs twice, so timeline, totals and drilldown records exist with no `language` field (all submissions/forms) and with `language: 'cy'` (Welsh submissions/forms only - see [`WELSH`](../src/constants.js)). Reporting endpoints accept an optional `language` parameter to pick which variant to read back.
- **Functional area metrics** – about the use of specific features of the platform, grouped by `FunctionalAreaType`: `Signin` (forms-identity events), `CopyAnswers`, `CopyPage` and `CopyForm`. These are not split by language.

All metric documents live in a single Mongo collection (see [`METRICS_COLLECTION_NAME`](../src/mongo.js)), distinguished by a `type` discriminator field.

## Data structures

All types are stored as plain documents in the metrics collection, and are typed via `@defra/forms-model` (`FormMetricName`, `FunctionalAreaMetricName`, `FormMetricType`, `FunctionalAreaType`, `FormStatus`). The `type` field determines which "shape" a document has:

| `type` (`FormMetricType`)                      | Purpose                                                                                                                                                       | Written by                                                     | Read by                                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `overview-metric`                              | One snapshot document per form/status (draft or live) describing the form's current state (name, org, language, features)                                     | `saveFormOverviewMetrics`                                      | `getAllOverviewMetrics` → `generateReport`, `generateFunctionalAreaReport`                                    |
| `timeline-metric`                              | An immutable event record: "this happened, at this time, for this form" (e.g. a submission, a publish, a page copied)                                         | `saveFormTimelineMetrics`, `saveFunctionalAreaTimelineMetrics` | `getAllTimelineMetrics` / `getFormTimelineMetricsCursor` → `recalcFormMetrics`, `recalcFunctionalAreaMetrics` |
| `totals-metric`                                | A pre-computed rollup of form metrics covering all the time windows (last 7 days, last 30 days, etc.) - one per language variant (all languages + Welsh-only) | `updateMetricTotals`                                           | `getMetricTotals` → `generateReport` / `generateReportForForm`                                                |
| `functional-area-totals-metric`                | A pre-computed rollup of functional area metrics covering the same time windows - one per `FunctionalAreaType`                                                | `updateFunctionalAreaMetricTotals`                             | `getFunctionalAreaMetricTotals` → `generateFunctionalAreaReport`                                              |
| `drilldown-metric`                             | The individual timeline records that make up a form metric tile's count, saved separately so the totals document stays small                                  | `saveDrilldownRecords` (via `saveDrilldown`)                   | `getDrilldownRecords` → `generateDrilldownReport`                                                             |
| `form-metric-control` (not a `FormMetricType`) | Singleton lock/checkpoint record used to serialize the job across multiple containers and remember where collection left off                                  | `grabLock` / `releaseLock` / `clearMetricsData`                | `runMetricsCollectionBatch`                                                                                   |

### `FormOverviewMetric`

One per `(formId, formStatus)` pair, replaced wholesale on every collection run:

```js
{
  type: 'overview-metric',
  formId: 'abc123',
  formStatus: 'live' | 'draft',
  language: 'cy',       // present only if the form supports/was submitted in Welsh; drives language filtering
  summaryMetrics: { name, organisation, teamName, /* + daysToPublish, republished added at read time */ },
  featureMetrics: { features: { /* e.g. 'Copy answers': true */ } }
}
```

### `FormTimelineMetric` (form metrics)

One per discrete event. `metricName` is one of the `FormMetricName` values, each with a **calculation type** defined in [`metricConfig`](../src/service/metrics-helper.js) (metrics not listed there default to `Accumulation`):

| `FormMetricName`      | Calculation type          | Meaning                                                                                                                |
| --------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `NewFormsCreated`     | AccumulationWithDrilldown | Count of forms created in the window, drilldown available                                                              |
| `FormsFirstPublished` | AccumulationWithDrilldown | Count of first-time publishes                                                                                          |
| `FormsRePublished`    | AccumulationWithDrilldown | Count of subsequent republishes                                                                                        |
| `Submissions`         | AccumulationWithDrilldown | Count of form submissions (live only counts toward windowed totals; draft submissions are tracked separately per-form) |
| `FormsInDraft`        | Snapshot                  | Point-in-time count of forms currently in draft with no live version                                                   |
| `TimeToPublish`       | Average                   | Days between first draft and first publish, averaged across forms in the window                                        |

```js
{
  type: 'timeline-metric',
  formId: 'abc123',
  formStatus: 'live' | 'draft',
  metricName: 'Submissions' | 'FormsFirstPublished' | ...,
  metricValue: 1,       // or a day-count for TimeToPublish, or a running count for FormsInDraft
  createdAt: Date,      // a BSON date, or an ISO string for records received from forms-submission
  language: 'cy'        // only present on records collected during the Welsh-only pass
}
```

### `FunctionalAreaTimelineMetric` (functional area metrics)

Stored with the same `type: 'timeline-metric'` as form metrics, but `metricName` is a `FunctionalAreaMetricName` and there is never a `language` field:

| `FunctionalAreaType` | `FunctionalAreaMetricName`                                                                                                                                                                                            | Source                                                                                               | Calculation type                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `Signin`             | `Registration`, `SuccessfulAuthentication`, `TooManyCodeRequests`, `IncorrectCodeEntered`, `AccountDeletion`, `EmailAddressUpdate`, `PhoneNumberUpdate`, `AccountRecoveryJourney`, `AccountRecoveryDetailsNotMatched` | One `IDENTITY_*` audit event type each (see [`metrics-signin.js`](../src/service/metrics-signin.js)) | Accumulation                            |
| `CopyAnswers`        | `CopyAnswersForm`                                                                                                                                                                                                     | `FORM_OPTION_UPDATED` audit events (the form's `allowCopy` option)                                   | Snapshot (forms with it enabled)        |
| `CopyAnswers`        | `CopyAnswersSubmission`                                                                                                                                                                                               | forms-submission timeline (collected with the form metrics, not from audit)                          | Accumulation (live only)                |
| `CopyPage`           | `CopyPage`                                                                                                                                                                                                            | `FORM_UPDATED` audit events with `requestType: COPY_PAGE`                                            | Accumulation, counted per form          |
| `CopyForm`           | `CopyForm`                                                                                                                                                                                                            | `FORM_COPIED` audit events                                                                           | Accumulation, counted per form + status |

`CopyPageTopForm` and `CopyFormTopForm` are defined in `@defra/forms-model` but aren't collected; the "top forms" are derived from the per-form counts at read time.

```js
{
  type: 'timeline-metric',
  metricName: 'CopyForm' | 'CopyPage' | 'Registration' | ...,
  metricValue: 1,                         // or the number of enabled forms for a Snapshot metric
  formId: 'abc123',                       // optional - the form the event relates to (see below)
  formStatus: 'live' | 'draft',           // optional - only for metrics configured with a status (copy form)
  metricContext: { formIds: ['abc123'] }, // only for Snapshot metrics - the forms currently counted
  createdAt: Date
}
```

How `formId` and `formStatus` are taken from the audit record is configured per metric in `metricConfig`:

- By default `formId` is the audit record's `data.formId` (`getMetricFormId`).
- `CopyForm` sets `formIdProperty: 'sourceFormId'` and `formStatusProperty: 'sourceStatus'`, so each copy is counted against the form that **was copied** and the status of the version it was copied from, not the new form (`getMetricFormStatus` ignores values that aren't a valid `FormStatus`).

### `FormTotalsMetric`

The form metrics rollup - one is stored per language variant (no `language` field for the all-languages totals, `language: 'cy'` for the Welsh-only totals). Each time-window key holds a map of `metricName → { count }` (or `{ count, details }` for drilldown-enabled metrics before they're stripped out and persisted separately):

```js
{
  type: 'totals-metric',
  language: 'cy',       // omitted for the all-languages totals document
  last7Days:  { NewFormsCreated: { count }, Submissions: { count }, FormsInDraft: { count }, TimeToPublish: { count }, ... },
  prev7Days:  { ... },
  last30Days: { ... },
  prev30Days: { ... },
  lastYear:   { ... },
  prevYear:   { ... },
  allTime:    { ... },
  // per-form maps, not time-windowed
  liveSubmissions:  { formId: totalCount },
  draftSubmissions: { formId: totalCount },
  daysToPublish:    { formId: days },
  republished:      { formId: count },
  earliestDate: Date,   // earliest submission ever seen (fallback if none)
  updatedAt: Date
}
```

### `FunctionalAreaTotalsMetric`

The functional area rollup - one per `FunctionalAreaType`, with the same time windows as the form totals. Metrics configured with `countPerForm` (`CopyPage`, `CopyForm`) also carry per-form counts in each window, and metrics that carry a `formStatus` (`CopyForm`) additionally split those counts by status:

```js
{
  type: 'functional-area-totals-metric',
  area: 'Signin' | 'CopyAnswers' | 'CopyPage' | 'CopyForm',
  last7Days: {
    CopyForm: {
      count: 4,                                   // total events in the window
      countsPerForm: { 'form-a': 3, 'form-b': 1 }, // CopyPage, CopyForm - total per form
      countsPerFormStatus: {                       // CopyForm only - per form, split by source status
        'form-a': { draft: 1, live: 2 },
        'form-b': { live: 1 }
      }
    }
  },
  prev7Days:  { ... },
  last30Days: { ... },
  prev30Days: { ... },
  lastYear:   { ... },
  prevYear:   { ... },
  allTime:    { ... },
  liveSubmissions:  { formId: totalCount }, // only populated by submission metrics (CopyAnswersSubmission)
  draftSubmissions: { formId: totalCount },
  earliestDate: Date,   // earliest metric seen for the area (fallback if none)
  updatedAt: Date
}
```

A metric only appears in a window once there has been activity for it, so consumers should treat each `window[metricName]` as optional.

### `FormDrilldownMetric`

The raw contributing records behind an `AccumulationWithDrilldown` tile, saved with enough context to look them back up:

```js
{
  type: 'drilldown-metric',
  periodName: 'last7Days' | 'last30Days' | 'allTime',
  metricName: 'Submissions' | ...,
  formId, metricValue, createdAt,
  language: 'cy'   // carried over from the parent totals document, if present
}
```

Only `last7Days`, `last30Days` and `allTime` are exposed for drilldown (see `metricDrilldownPeriods`); the other windows (`prev7Days`, `prev30Days`, `lastYear`, `prevYear`) are used for trend comparisons only. Functional area metrics have no drilldown.

### Control record (`form-metric-control`)

A singleton document that prevents two containers running the job concurrently and records where the last successful run got to:

```js
{
  type: 'form-metric-control',
  locked: boolean,
  jobStart: Date,
  jobEnd: Date | null,
  lastSuccessfulRunDate: Date | null,
  lastRunResult: string,
  updatedAt: Date
}
```

## Gathering process (collection)

Collection is triggered by a cron schedule (`config.metricsCrontab`, registered in [`cron.js`](../src/plugins/cron.js)) or manually via `POST /report/regenerate`. Both call `runMetricsCollectionJob` in [`metrics-job.js`](../src/service/metrics-job.js).

```mermaid
flowchart TD
    A[Cron trigger / POST /report/regenerate] --> B[runMetricsCollectionJob]
    B --> C[runMetricsCollectionBatch]
    C --> D{grabLock}
    D -- already locked --> Z[Abort - another container running]
    D -- lock acquired --> E[collectMetrics]
    E --> F["collectManagerOverviewMetrics (returns language-capable form ids)"]
    F --> G["Per day: collectTimelineMetrics from forms-submission (all languages + Welsh-only)"]
    G --> H["Per day: collectTimelineMetricsFromAudit (all languages + Welsh-only)"]
    H --> H2["Per day: functional area metrics from audit (sign-in, copy answers, copy page, copy form)"]
    H2 --> I["recalcFormMetrics x2 -> FormTotalsMetric per language"]
    I --> J[updateMetricTotals + saveDrilldown]
    J --> I2["recalcFunctionalAreaMetrics x4 -> FunctionalAreaTotalsMetric per area"]
    I2 --> J2[updateFunctionalAreaMetricTotals]
    J2 --> K[releaseLock, record lastSuccessfulRunDate]
    K --> L{processMoreBatches?}
    L -- yes --> C
    L -- no --> M[Done]
```

**1. Locking** – `grabLock` atomically flips the control record to `locked: true` so only one container processes a batch at a time; if already locked, the job silently exits.

**2. Batching** – `collectMetrics` figures out the date range to process: from `lastSuccessfulRunDate + 1 day` up to yesterday, capped at `MAX_DAYS_PER_BATCH` (30) days per batch. This lets a first-ever run backfill history (from a fixed `EARLIEST_REPORT_DATE_AS_STRING` of `2025-07-01`) in manageable chunks, running `runMetricsCollectionBatch` repeatedly (`processMoreBatches`) until caught up.

**3. Overview metrics** (`collectManagerOverviewMetrics`) – calls `forms-manager`'s `/report/overview` endpoint page by page (20 forms/page, to keep each call under a second), deletes all existing overview documents, and re-saves fresh draft/live snapshots per form. While paging through, it also builds and returns `{ draftIds, liveIds }` – sets of form IDs whose draft/live overview shows a `language` (e.g. Welsh) – used to scope the Welsh-only audit pass below.

**4. Timeline metrics from submissions** (`collectTimelineMetrics`) – for each day in the batch, calls `forms-submission`'s `/report/timeline?date=...` endpoint and stores each returned entry as a timeline metric (this includes `CopyAnswersSubmission` as well as `Submissions`). This runs **twice per day**: once with no `language` param (all languages) and once with `language=cy` (Welsh-only); Welsh-only records are tagged with `language: 'cy'` before being saved.

**5. Form metrics from audit events** (`collectTimelineMetricsFromAudit`) – derives additional form timeline metrics directly from this service's own audit trail for the same day, also run twice per day (all languages, then Welsh-only using `languageFormIds` to restrict the audit query to language-capable forms):

- `FORM_CREATED` audit events → `NewFormsCreated` metric (`collectFormsCreatedMetrics`).
- `FORM_LIVE_CREATED_FROM_DRAFT` audit events → either `FormsFirstPublished` (+ `TimeToPublish`, calculated from the form's first draft) on first publish, or `FormsRePublished` on subsequent publishes (`collectFormsPublishedMetrics`). On the Welsh-only pass, first-publish/first-draft lookups are skipped unless the form is in `languageFormIds`.
- A `FormsInDraft` snapshot metric for the day: yesterday's value for that language (`getNumberOfFormsInDraft`) + forms created − forms first published.

**6. Functional area metrics from audit events** – once per day (no language split), via `collectFunctionalAreaMetricsFromAuditByType` in [`metrics-functional-area.js`](../src/service/metrics-functional-area.js), called from `collectSigninMetricsFromAudit`, `collectCopyAnswersMetricsFromAudit`, `collectCopyPageMetricsFromAudit` and `collectCopyFormMetricsFromAudit`. Each call reads one audit event type (optionally filtered by `data.requestType`, e.g. `COPY_PAGE`) in `createdAt` order, then either:

- **non-Snapshot metrics** – saves one timeline metric per audit record with `metricValue: 1`, plus `formId` / `formStatus` taken from the audit record as configured in `metricConfig` (see above); or
- **Snapshot metrics** (`CopyAnswersForm`) – starts from the previous day's set of form IDs (`getFunctionalAreaMetricFromPreviousDay` → `metricContext.formIds`), adds or removes forms according to the metric's `valueFunc` (1 = enabled, 0 = disabled, -1 = no change), and saves a single metric for the day whose `metricValue` is the number of enabled forms.

**7. Form recalculation** (`recalcFormMetrics` in [`metrics-report.js`](../src/service/metrics-report.js)) – run once per language (all languages, then Welsh-only) once all days in the batch are stored. It walks every form timeline metric matching that language (via a Mongo cursor) and buckets it into fixed windows relative to the report date: `last7Days`, `prev7Days`, `last30Days`, `prev30Days`, `lastYear`, `prevYear`, `allTime` (`handleAllTimeslots` in [`metrics-totals.js`](../src/service/metrics-totals.js)). For each window, `handleMetricValue` applies the metric's calculation type:

- **Accumulation / AccumulationWithDrilldown** – running sum (`updateMetricTotal`); drilldown-enabled metrics also keep a `details` array of the minimal contributing records (`last7Days`, `last30Days` and `allTime` only). Non-live submissions are excluded from the windowed totals.
- **Snapshot** – last value wins (`setMetricTotal`), used for `FormsInDraft`. Since the cursor can return `FormsInDraft` records for other languages too, non-matching-language records are skipped explicitly before applying the calc type.
- **Average** – running total + count (`updateMetricAverage`), divided down to an average by `calcAverages` at the end.

It also builds per-form maps outside the time windows: total live/draft submissions per form, days-to-publish per form, and republish counts per form — these back the per-row columns in the overview table rather than the summary tiles. The resulting totals document is tagged with `language` if one was supplied.

**8. Form persistence** (`updateMetricTotals`) – takes an array of totals (one per language) and replaces all `totals-metric` and `drilldown-metric` documents: existing records are deleted, then for each language's totals, `saveDrilldown` extracts and stores each tile's `details` array as separate drilldown documents (tagged with the same `language`, to keep the totals document small), then the stripped-down totals are saved.

**9. Functional area recalculation** (`recalcFunctionalAreaMetrics`) – run once per `FunctionalAreaType`, reading only that area's metric names (and only records with no `language`). It uses the same windows and calculation types as the form recalculation, with these differences:

- Submission metrics (`CopyAnswersSubmission`) are added to per-form live/draft submission maps, and only live ones count towards the windowed totals.
- For metrics configured with `countPerForm`, `updateMetricTotal` also adds the metric to `countsPerForm[formId]`, and, if the metric has a `formStatus`, to `countsPerFormStatus[formId][formStatus]`.
- `earliestDate` is the earliest metric seen for the area.

**10. Functional area persistence** (`updateFunctionalAreaMetricTotals`) – deletes all `functional-area-totals-metric` documents and saves one per area.

**11. Unlocking** (`releaseLock`) – always runs (`finally`), records success/failure message and, on success, advances `lastSuccessfulRunDate` to the batch's end date so the next run resumes from there.

All of collection runs inside a single Mongo `ClientSession`/transaction per batch (`session.withTransaction`), so a failed batch leaves previously-committed data untouched.

## Reporting process (`/report` routes)

Defined in [`routes/report.js`](../src/routes/report.js). These routes read pre-computed data — apart from `GET /report/{formId}`, no aggregation happens on request.

```mermaid
flowchart LR
    subgraph Routes
      R1["GET /report?language="]
      R2["GET /report/:formId?language="]
      R3["GET /report/:period/:metricName/:language?"]
      R5["GET /report-functional-area/:area"]
      R6["GET /report-submissions?earliestDate="]
      R4[POST /report/regenerate]
    end
    R1 --> S1[generateReport]
    R2 --> S2[generateReportForForm]
    R3 --> S3[generateDrilldownReport]
    R5 --> S5[generateFunctionalAreaReport]
    R6 --> S6[generateSubmissionsReport]
    R4 --> S4[clearMetricsDatabase + runMetricsCollectionJob]

    S1 --> D1[(overview-metric docs)]
    S1 --> D2[(totals-metric doc, filtered by language)]
    S2 --> D3[recalcFormMetrics over the form's timeline docs, filtered by language]
    S3 --> D4[(drilldown-metric docs, filtered by language)]
    S5 --> D5[(functional-area-totals-metric doc for the area)]
    S5 --> D1
    S6 --> D6[(live Submissions timeline docs)]
```

### `GET /report`

Handled by `generateReport(filter)`:

- Fetches all overview documents via `getAllOverviewMetrics`, optionally filtered by `searchText` (form name, case-insensitive regex), `status` (draft/live), `org` and `language` (all via query params validated by Joi; `language` may only be `cy`).
- Fetches the totals document for that `language` via `getMetricTotals(filter.language, session)`.
- Calls `applyExtraColumns` to merge in `submissionsCount`, `daysToPublish` and `republished` (looked up per-form from the totals' per-form maps) into each overview row.
- Returns `{ overview: [...], totals: {...} }` — `overview` drives the per-form table, `totals` drives the summary tiles. If the metrics records are missing, it logs an error and returns empty metrics.

### `GET /report/{formId}`

Handled by `generateReportForForm(formId, language)` (`language` is an optional query param):

- Instead of reading pre-aggregated totals, it re-runs `recalcFormMetrics` scoped to just that form's timeline documents for the given `language` (via `getFormTimelineMetricsCursor`), as of "yesterday", giving per-form windowed totals on demand.
- Adds `earliestDate`/`updatedAt` from the matching-language totals document so the UI can show the overall reporting date range.
- Returns `{ totals: {...} }`.

### `GET /report/{period}/{metricName}/{language?}`

Handled by `generateDrilldownReport(period, metricName, language)`:

- `period` must be one of `last7Days`, `last30Days`, `allTime` (the only periods drilldown is retained for); `metricName` must be a valid `FormMetricName`; `language`, if given, must be `cy`.
- Reads matching drilldown documents via `getDrilldownRecords` (filtered by `language`) and returns `{ drilldownRows: [...] }` — the list of individual events that make up a summary tile, for the "click a tile to see details" UI.

### `GET /report-functional-area/{area}`

Handled by `generateFunctionalAreaReport(area)` in [`metrics-functional-area.js`](../src/service/metrics-functional-area.js); `area` must be a `FunctionalAreaType`.

- Reads the area's `functional-area-totals-metric` document (or empty totals if none has been stored yet).
- Selects the forms in the area from the overview documents. How depends on `FunctionalAreaFeatureMap`:
  - **`Signin`, `CopyAnswers`** – forms whose `featureMetrics.features` include the area's feature text (e.g. `'Copy answers'`).
  - **`CopyPage`, `CopyForm`** – these are designer actions rather than form features, so forms are selected by whether they appear in the area metric's `allTime.countsPerForm` (`getFormsWithFunctionalAreaActivity`). Where a form has both a draft and a live overview document, only the most recently updated is kept, as just the form details (name, slug, organisation) are needed.
- Maps each selected form to a row (`applySubmissionCountsForFunctionalArea`) with `formId`, `formName`, `formStatus`, `summaryMetrics`, `featureMetrics` and `submissionsCount` (from the totals' live/draft submission maps, so always 0 for areas without submission metrics).
- Returns `{ totals: {...}, overview: [...] }`. For `CopyPage` and `CopyForm`, consumers build their per-form rows from `totals[window][metricName].countsPerForm` (or `countsPerFormStatus` for one row per form and status), looking up the form details from `overview` by `formId`.

### `GET /report-submissions`

Handled by `generateSubmissionsReport(earliestDate)` in [`metrics-submissions.js`](../src/service/metrics-submissions.js); `earliestDate` is an optional query param defaulting to `EARLIEST_REPORT_DATE_AS_STRING`.

- Builds a bucket for every month (in UK time) from `earliestDate` to yesterday, then reads every live, all-languages `Submissions` timeline metric and adds it to its month and form.
- Returns `{ 'YYYY-MM': { formId: count } }`.

### `POST /report/regenerate`

Admin-only (requires the `DeadLetterQueues` scope). Clears the metrics data (`clearMetricsDatabase`) and kicks off `runMetricsCollectionJob` **without awaiting it** ("fire-and-forget") so the HTTP request doesn't time out while the (potentially multi-batch, historical) job runs in the background.

Submission records in forms-submission are removed over time by a TTL, so not all history can be regenerated. `clearMetricsDatabase` therefore asks forms-submission for its earliest remaining submission (`/report/earliest-submission`, via `getLastRetainedMetricsDate`):

- If there is one, and it's after `EARLIEST_REPORT_DATE_AS_STRING`, timeline metrics up to and including that day are **retained** (`buildClearMetricsFilter` matches `createdAt` as either a date or an ISO string), everything else except the control record is deleted, and `lastSuccessfulRunDate` is set to that day so collection resumes from the following day.
- Otherwise all metrics except the control record are deleted and `lastSuccessfulRunDate` is reset, so collection starts again from `EARLIEST_REPORT_DATE_AS_STRING`.

## Key files

| File                                                                                                      | Responsibility                                                                                                   |
| --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| [`src/routes/report.js`](../src/routes/report.js)                                                         | HTTP routes, request validation                                                                                  |
| [`src/service/metrics-job.js`](../src/service/metrics-job.js)                                             | Job orchestration, locking, batching loop                                                                        |
| [`src/service/metrics.js`](../src/service/metrics.js)                                                     | Collection job steps for a batch (`collectMetrics`), clearing metrics for regeneration                           |
| [`src/service/metrics-collector.js`](../src/service/metrics-collector.js)                                 | Collecting overview metrics from forms-manager, and form timeline metrics from forms-submission and audit events |
| [`src/service/metrics-report.js`](../src/service/metrics-report.js)                                       | Form totals recalculation, and the form, single-form and drilldown reports                                       |
| [`src/service/metrics-functional-area.js`](../src/service/metrics-functional-area.js)                     | Functional area collection from audit events, totals recalculation and report                                    |
| [`src/service/metrics-signin.js`](../src/service/metrics-signin.js)                                       | Which audit events make up the sign-in metrics                                                                   |
| [`src/service/metrics-copy-answers.js`](../src/service/metrics-copy-answers.js)                           | Collecting copy answers metrics                                                                                  |
| [`src/service/metrics-copy-page.js`](../src/service/metrics-copy-page.js)                                 | Collecting copy page metrics                                                                                     |
| [`src/service/metrics-copy-form.js`](../src/service/metrics-copy-form.js)                                 | Collecting copy form metrics                                                                                     |
| [`src/service/metrics-submissions.js`](../src/service/metrics-submissions.js)                             | Monthly submissions per form report                                                                              |
| [`src/service/metrics-totals.js`](../src/service/metrics-totals.js)                                       | Adding metrics into the time-window totals (sums, snapshots, averages, drilldown details, per-form counts)       |
| [`src/service/metrics-helper.js`](../src/service/metrics-helper.js)                                       | Metric configuration (`metricConfig`), date and timeslot helpers, averages, empty metrics                        |
| [`src/service/metrics-call-wrapper.js`](../src/service/metrics-call-wrapper.js)                           | Calls to forms-manager and forms-submission                                                                      |
| [`src/plugins/cron.js`](../src/plugins/cron.js)                                                           | Schedules the job via `node-cron`                                                                                |
| [`src/repositories/metrics-repository.js`](../src/repositories/metrics-repository.js)                     | Mongo reads/writes for overview, timeline, totals and drilldown documents                                        |
| [`src/repositories/metrics-func-area-repository.js`](../src/repositories/metrics-func-area-repository.js) | Saving functional area timeline metrics                                                                          |
| [`src/repositories/metrics-job-repository.js`](../src/repositories/metrics-job-repository.js)             | Control record locking, and clearing metrics data                                                                |
| [`src/repositories/audit-record-repository.js`](../src/repositories/audit-record-repository.js)           | Reads the audit events that metrics are derived from                                                             |
| [`src/constants.js`](../src/constants.js)                                                                 | Defines the `WELSH` language code used throughout language filtering, and the window lengths                     |
