# @nestarc/outbox usage and API reference

This reference describes **0.5.0**. Read `USAGE.md` from the npm package version you installed. For the 0.3.0 contract, use the [v0.3.0 README](https://github.com/nestarc/outbox/blob/v0.3.0/README.md).

Start with [installation and the quick start](README.md#installation). PostgreSQL is the only supported database; PostgreSQL 16 is the automated verification baseline. An older minimum version has not been established by this project's tests.

- [Configuration](#configuration)
- [Prisma 7 client](#prisma-7-client)
- [Event metadata and bulk emit](#event-metadata)
- [Admin and DLQ API](#admin-and-dlq-api)
- [Tenant policies](#tenant-policies)
- [Observability hooks](#observability-hooks)
- [Wakeup and reconnect](#wakeup-and-reconnect)
- [Retry and backoff](#retry-and-backoff)
- [Claims and leases](#multi-instance-safety)
- [Delivery and duplicates](#delivery-contract-and-duplicate-handling)
- [Graceful shutdown](#graceful-shutdown)
- [Schema diagnostics and upgrades](#schema-diagnostics-and-upgrades)

## Configuration

Use these runtime settings in `forRoot()` or the `forRootAsync()` factory result. With async registration, `transport`, `tenantProvider`, and `isGlobal` belong at the top level; `tenancy.provider` is only a synchronous registration option. See [the async example](README.md#async-registration).

| Option                            | Type                                    | Default                             | Description                                                                                                                                                                                  |
| --------------------------------- | --------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prisma`                          | class ref / instance                    | **required**                        | Client instance, or a class reference in `forRoot()` exported by a global module. Async factories normally return the injected client instance. See `PrismaLike` for the required interface. |
| `polling.enabled`                 | `boolean`                               | `true`                              | Periodic polling must stay enabled. Explicit `false` is rejected at module initialization.                                                                                                   |
| `polling.interval`                | `number`                                | `5000`                              | Milliseconds between polling cycles; safe integer from 1 through `2147483647`                                                                                                                |
| `polling.batchSize`               | `number`                                | `100`                               | Maximum events processed per polling cycle; safe integer from 1 through `10000`                                                                                                              |
| `retry.maxRetries`                | `number`                                | `5`                                 | Maximum delivery attempts before marking an event `FAILED`; positive PostgreSQL `INT` range                                                                                                  |
| `retry.backoff`                   | `'fixed' \| 'exponential'`              | `'exponential'`                     | Backoff strategy between retries                                                                                                                                                             |
| `retry.initialDelay`              | `number`                                | `1000`                              | Initial delay in ms (base for exponential, constant for fixed); non-negative safe integer no greater than `retry.maxDelay`                                                                   |
| `retry.maxDelay`                  | `number`                                | `86400000`                          | Maximum persisted retry delay in ms. Must be no greater than `2147483647`; exponential delays saturate at this value.                                                                        |
| `delivery.mode`                   | `'local' \| 'publisher'`                | `'local'`                           | `local` requires registered `@OnOutboxEvent()` handlers; `publisher` sends records to a broker-style transport without requiring local handlers.                                             |
| `transport`                       | `Type`                                  | `LocalTransport`                    | Custom transport class implementing `OutboxTransport` or `OutboxPublisher`. For `forRootAsync`, register this as a top-level option so Nest can inject its constructor dependencies.         |
| `tenancy.provider`                | `OutboxTenantProvider` / `Type`         | none                                | Optional trusted tenant provider for `forRoot`. `LocalTransport` restores context with `provider.runWithTenant()` when available.                                                            |
| `tenantProvider`                  | `OutboxTenantProvider` / `Type`         | none                                | `forRootAsync` top-level tenant provider registration. Provider classes are constructed by Nest and may inject dependencies from `imports`.                                                  |
| `tenancy.policy`                  | `optional \| required \| require-match` | `optional`                          | Producer provenance policy. `required` rejects a missing tenant; `require-match` also compares an explicit tenant with the provider exactly.                                                 |
| `hooks`                           | `OutboxHooks`                           | none                                | Optional lifecycle callbacks for emit, poll, dispatch success/failure, retry, and dead-letter metrics/tracing. Hook failures are logged and swallowed.                                       |
| `wakeup.enabled`                  | `boolean`                               | `false`                             | Enable PostgreSQL `LISTEN/NOTIFY` wakeup in addition to polling. Requires `pg` or a custom `clientFactory`.                                                                                  |
| `wakeup.channel`                  | `string`                                | `'outbox_events'`                   | Non-empty PostgreSQL notification channel; no NUL and at most 63 UTF-8 bytes.                                                                                                                |
| `wakeup.connectionString`         | `string`                                | `pg` default                        | Connection string for the notification client; an empty string permits the usual `pg` environment defaults.                                                                                  |
| `wakeup.reconnectDelay`           | `number`                                | `5000`                              | Positive safe-integer base reconnect delay in ms. Consecutive failures back off exponentially up to 60 seconds and reset after a successful `LISTEN`.                                        |
| `wakeup.clientFactory`            | `OutboxWakeupOptions['clientFactory']`  | default `pg` client                 | Optional application-owned factory returning a client, null, or a Promise of either; must be a function.                                                                                     |
| `lease.duration`                  | `number`                                | `stuckThreshold` or `300000`        | Positive safe-integer claim lifetime in ms. Active callbacks renew the lease; expired claims are eligible for recovery.                                                                      |
| `lease.heartbeatInterval`         | `number`                                | `max(1, floor(lease.duration / 3))` | Heartbeat interval in ms. Must be positive and less than half of `lease.duration`.                                                                                                           |
| `lease.heartbeatFailureTolerance` | `number`                                | `1`                                 | Non-negative integer count of heartbeat errors tolerated before the claimant abandons completion and lets the lease expire.                                                                  |
| `isGlobal`                        | `boolean`                               | `true`                              | Register the module globally so `OutboxEmitter` is available everywhere                                                                                                                      |
| `stuckThreshold`                  | `number`                                | `300000`                            | Deprecated positive safe-integer compatibility alias for `lease.duration`; ignored when `lease.duration` is set.                                                                             |

Runtime option validation rejects invalid supported values with `OutboxConfigurationError` and code `OUTBOX_INVALID_CONFIGURATION`. This includes `polling.enabled: false`: LISTEN/NOTIFY cannot replace periodic polling. Hook members and notification/tenant-provider callbacks must be functions when supplied; tenancy policy and object shapes are validated too.

Async factories must not return provider-registration fields; those are rejected separately. Nest dependency injection, custom callback execution, and database connectivity can also produce their own errors. `OutboxWakeupUnavailableError` remains exported for compatibility but is not a current startup failure path.

Use singleton providers for `@OnOutboxEvent()` handlers. Nest request scope
propagates through dependencies, so even an indirect dependency on `REQUEST`
can prevent initialization. Outbox rejects request-scoped or transient handlers
and workers that depend on request scope. Check the options factory, Prisma,
transport and local tenant provider. A singleton tenant provider can read
`AsyncLocalStorage` without injecting `REQUEST`.

Finish handler and transport setup in `onModuleInit()`. During application
bootstrap, Outbox activates polling and LISTEN once all modules have finished
`onModuleInit()`. Other `onApplicationBootstrap()` hooks may still be running.
Manual poll requests on the module's worker are ignored before activation.

Rows read by the poller and admin APIs are also checked before exposure or
delivery; corrupt status, retry, date, payload, or headers values throw
`OutboxPersistedInvariantError` with code
`OUTBOX_PERSISTED_INVARIANT_VIOLATION`.

## Prisma 7 client

`@nestarc/outbox` supports Prisma 5, 6, and 7 clients. Prisma 7 requires a driver adapter when your application constructs `PrismaClient`; install and configure `@prisma/adapter-pg` and `pg`:

```bash
npm install @prisma/adapter-pg@7 pg
```

```typescript
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL,
});
export const prisma = new PrismaClient({ adapter });
```

Pass that configured client (or your Nest `PrismaService` wrapper) to `OutboxModule`. Outbox does not create or replace the application's Prisma client or connection pool.

## Event Metadata

`emit()` accepts optional metadata that is stored with the event and later exposed on `OutboxRecord` and `OutboxHandlerContext`.

```typescript
await outbox.emit(tx, new OrderCreatedEvent(order.id, total), {
  tenantId: tenant.id,
  aggregateType: 'Order',
  aggregateId: order.id,
  partitionKey: order.id,
  idempotencyKey: requestId,
  correlationId: requestId,
  causationId: commandId,
  headers: { source: 'orders-api' },
  occurredAt: new Date(),
});
```

`emitMany()` accepts either plain events or per-event metadata entries:

```typescript
await outbox.emitMany(tx, [
  {
    event: new OrderCreatedEvent(order.id, total),
    options: { aggregateId: order.id },
  },
  { event: new OrderPaidEvent(order.id), options: { aggregateId: order.id } },
]);
```

Producer input is validated before any database call:

| Field                                                     | Contract                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eventType`                                               | Required canonical non-empty string with no leading/trailing whitespace, at most 255 characters.                                                                                                                                                                                                     |
| `tenantId`                                                | Canonical non-empty string, at most 255 characters. `undefined`/omitted falls back to the provider; `null` is rejected. Use `tenantScope: 'global'` for intentional global events.                                                                                                                   |
| aggregate/partition/idempotency/correlation/causation ids | Canonical non-empty string with no leading/trailing whitespace, at most 255 characters. These optional metadata fields may be `null`/omitted; an empty string is rejected.                                                                                                                           |
| `payload`                                                 | Plain JSON object only. Nested values may be finite numbers, strings, booleans, null, arrays, and plain objects. `BigInt`, `Date`, class/collection instances, functions, symbols, `undefined`, circular values, and nesting beyond 100 levels are rejected. UTF-8 serialized size is at most 1 MiB. |
| `headers`                                                 | Plain object with canonical non-empty keys up to 255 characters and string values up to 8,192 characters. Empty string values are allowed. Total UTF-8 serialized size is at most 64 KiB.                                                                                                            |
| `occurredAt`                                              | A valid `Date`; invalid dates are rejected rather than becoming `null` or database time.                                                                                                                                                                                                             |

Invalid input throws `OutboxEnvelopeError` with stable code
`OUTBOX_INVALID_ENVELOPE`, plus `field` and `reason`, before SQL is called.
The reason is one of `invalid_type`, `empty`, `too_long`, `invalid_date`,
`unsupported_json_value`, `circular`, `too_deep`, or `too_large`.

`emitMany()` validates the complete input before staging its first row. A missing
array element raises `OutboxEnvelopeError` with its index, e.g. `events[1000]`.
An event can itself have an `event` payload field. The emitter recognizes its
`getEventType()` and `toPayload()` methods before checking for a wrapper. When
the Prisma transaction client exposes `$executeRawUnsafe`, it inserts at most
1,000 rows (12,000 bind values) per statement, staying below both PostgreSQL's
65,535 bind limit and practical JavaScript variadic-call limits. Every chunk
uses the same caller-owned transaction client; let an insert rejection escape
the transaction callback so the transaction rolls back. The fallback path also
prevalidates all entries, then inserts them through that same transaction.

`@OnOutboxEvent()` rejects the same event type twice in one decorator, and
discovery fails if the same provider instance, method, and event type is
registered twice. Different handlers may intentionally subscribe to the same
event type and still run as fan-out listeners.

## Admin and DLQ API

`OutboxOperatorService` is the privileged, global control-plane API. It can
read payloads, headers, errors, and statistics for every tenant and can mutate
every eligible row. Do not inject it directly into a tenant-facing HTTP
controller or expose it without application-level operator authorization.
`OutboxAdminService` remains as a deprecated compatibility alias for the same
global service.

```typescript
// Resolve only inside an already-authorized operator control plane.
const operator = app.get(OutboxOperatorService);
const failed = await operator.list({
  status: 'FAILED',
  tenantId: 'tenant-1',
});
if (failed.length > 0) {
  const retryResult = await operator.retry(failed[0].id);
  if (retryResult.outcome !== 'applied') {
    // Handle not_found, conflict, or lost_claim explicitly.
  }
}

const stats = await operator.getStats();
const health = await operator.getHealth({
  maxOldestPendingAgeMs: 60_000,
  maxFailedCount: 10,
});
```

For tenant-facing tooling, first authorize the caller and derive the expected
tenant from trusted application context, then create a fixed scope. Do not use
a tenant id copied directly from an untrusted URL, body, or header without that
authorization step.

```typescript
// Your guard/policy layer has already proven this identity and tenant access.
const expectedTenantId = request.auth.tenantId;
const tenantAdmin = app
  .get(OutboxTenantAdminService)
  .forTenant(expectedTenantId);

const failed = await tenantAdmin.list({ status: 'FAILED' });
const result = failed.length > 0 ? await tenantAdmin.retry(failed[0].id) : null;
const tenantStats = await tenantAdmin.getStats();
```

Every tenant-scoped read, aggregate, mutation, and purge includes the expected
`tenant_id` predicate in its SQL. A cross-tenant ID has the same outcome as
a missing row. Standard single-event mutations return `not_found`, while
[conditional tenant retry](#conditional-tenant-retry) returns `conflict`.
The application owns RBAC, authentication, guards and HTTP controllers.

Methods available on both scopes include

- `getStats()`
- `list(options?)`
- `listPage(options?)`
- `getById(id)`
- `retry(id)`
- `retryMany(ids)`
- `markFailed(id, reason)`
- `purgeSent({ before, limit })`
- `getHealth(options?)`

`retry()` and `retryMany()` only reset `FAILED` rows to `PENDING`; they do not
touch `PROCESSING` rows or reset `retry_count`. A manual retry clears
`last_error` and `processed_at`, then sets `next_attempt_at` to the database's
current time so it is explicitly due now. `markFailed()` only changes
`PENDING` rows; it records the reason and database completion time without
changing `retry_count`. `purgeSent()` only deletes `SENT` rows whose
`processed_at` is before the requested cutoff. No admin mutation overwrites an
active `PROCESSING` claim.

Both global and tenant-scoped `list()`, `listPage()`, and `purgeSent()` default
to 50 rows. Finite limits are truncated and clamped to 1–500. Non-numeric
values, `NaN`, and infinities raise `OutboxConfigurationError` with
`option: 'limit'` before any SQL runs.

Before retrying a timed-out delivery, check the receiver for a previous
commit using the event ID. The [failed event guide](https://nestarc.dev/guide/retry-failed-outbox-events)
walks through that decision. [Outbox Console](https://nestarc.dev/products/outbox-console/?src=github)
provides an optional self-hosted UI for inspecting a single event and
recording who requested a retry and why.

`list()` remains the compatibility range API. It now has a deterministic
display order of `created_at DESC, id DESC`; its `before`/`after` values are
date filters, not continuation tokens, so using only a timestamp from the last
record can still skip or repeat rows that share that timestamp. New code should
use `listPage()`:

```typescript
const first = await operator.listPage({ status: 'FAILED', limit: 50 });
const second = first.nextCursor
  ? await operator.listPage({
      status: 'FAILED',
      limit: 50,
      cursor: first.nextCursor,
    })
  : null;
```

`listPage()` orders by `(created_at DESC, id DESC)` and its versioned opaque
cursor is an exclusive boundary over that tuple. Cursor v2 preserves the database UTC timestamp with microsecond precision; public JavaScript `Date` values alone cannot reconstruct it. A v1 cursor is unsupported: discard it and request the first page again. Keep the same filters between pages. A malformed or unsupported cursor throws `OutboxCursorError` with stable
code `OUTBOX_INVALID_CURSOR`. Tenant-scoped pages retain the fixed tenant SQL
predicate. The cursor order is for deterministic admin traversal only and does
not imply delivery FIFO.

Single-record mutations return a discriminated result:

- `applied`: the compare-and-set transition committed.
- `not_found`: the event id did not exist when the operation observed it.
- `conflict`: the event exists in a source state that the operation does not
  allow; `currentStatus` contains that observed state.
- `lost_claim`: the operation observed an allowed source state, but another
  transaction changed it before the compare-and-set could commit.

The allowed source-state matrix is:

| Operation     | Allowed source | Result                      |
| ------------- | -------------- | --------------------------- |
| `retry`       | `FAILED`       | `PENDING` and due now       |
| `retryMany`   | `FAILED`       | `PENDING` and due now       |
| `markFailed`  | `PENDING`      | `FAILED` with operator note |
| `purgeSent`   | `SENT`         | row deleted                 |
| Any operation | `PROCESSING`   | unchanged                   |

`retryMany()` and `purgeSent()` remain count-returning batch operations. Their
SQL source predicates skip ineligible rows atomically. `retryMany()`
deduplicates ids and executes at most 10,000 ids per statement, below the
PostgreSQL bind limit. Chunks commit independently through the configured
Prisma client. If a later chunk fails, earlier chunks may have committed.
A retried event can reach `FAILED` again and qualify for a second retry.
Check the current status and receiver history before resubmitting only the IDs
that still need a retry. The returned count covers that invocation alone.

Admin pages use `(created_at DESC, id DESC)` indexes, including a tenant/status
composite path; retention deletes use partial `SENT(processed_at, id)` indexes.
`getStats()` is an exact, point-in-time set of four status aggregates rather
than an estimate, so it still reads every qualifying index/table entry and can
be expensive on a large retained history. Cache or sample outside this package
when an approximate dashboard is sufficient.

Outbox retains `payload`, `headers`, `last_error`, and all metadata for the
entire lifetime of each row. The built-in purge removes only `SENT` rows older
than the requested `processed_at` cutoff; `PENDING`, `PROCESSING`, and `FAILED`
rows have no automatic TTL. Applications own data classification, redaction
before emit/error recording, access control, backup policy, and any approved
archive or failed-row deletion workflow. Do not put credentials or unnecessary
personal data in payloads, headers, or error text.

### Conditional tenant retry

Use this optional API when approval covers one specific failure. A new attempt
can fail again under the same event ID. Bind the approved tenant, event ID and
`failureToken` to the application's review record. Keep that record server-side.
The token proves freshness only. The host authenticates the caller, checks
permission at execution, and decides whether the receiver needs another delivery.

#### When the receiver outcome is uncertain

An older delivery can still commit after a newer attempt rolls back. An empty
lookup at the receiver leaves that outcome unknown. A poller can also redeliver
without an operator after a timeout or an expired claim.

| Evidence for this business operation | Host decision |
| --- | --- |
| Committed result with the same request fingerprint | Return the first result after authorization. No requeue is needed, even if the sender still shows `FAILED`. |
| Same business key with a different fingerprint | Stop and reconcile the conflict. Preserve the original result. |
| Unknown outcome and durable receiver protection | Retry the reviewed failure with the same business key and content. |
| Unknown outcome and no reliable duplicate protection | Hold for investigation. A missing receipt or the last attempt's rollback alone cannot justify another delivery. |

For example, a shipping handler can reserve a unique `(tenantId, orderId, effectType)`
and commit the shipment, request fingerprint and original result together.
Keep the fingerprint outside the unique key so a changed request cannot reserve
a second shipment. Retain this record across automatic retries, operator replay,
delayed deliveries and recovery from backups. Clearing a completed Inbox payload
can preserve its identity and fingerprint. Deleting the receipt removes that
protection. A separate business record can survive both Inbox cleanup and HTTP
cache expiry.

If a sender commit response is lost, check the authorized approval receipt
before trying again. A queued receipt confirms the sender commit only. After a
manual hold, collect new evidence and review again. Replaying a cached decision
does not re-evaluate the receiver.

#### Deployment

1. Start with a current outbox schema. As the schema owner, set `search_path`
   to the trusted schema that owns `outbox_events`. Schedule the table lock and
   run [enable-failure-tokens.sql](src/sql/enable-failure-tokens.sql) once, as a
   complete file including its transaction and PL/pgSQL function. It adds a
   nullable UUID column and a row trigger. The standard setup and upgrade files
   leave this feature off.
2. The trigger covers every writer, including older pollers and `markFailed()`.
   It generates a new UUID on entry to `FAILED`, rotates it on edits to tracked
   failures, and clears it on exit. Existing failed rows keep a null token, even
   after edits. Review those through the existing operator process. A later
   failure after a trusted manual retry gets its own token.
3. Deploy the application with conditional retry enabled. The runtime needs
   SELECT on the full outbox row and UPDATE on the retry fields. Keep DDL and
   trigger controls with the schema owner. Never bypass the trigger for imports
   or replication into a writable queue. If tracking was interrupted, invalidate
   outstanding approvals and reinstall tracking before accepting new ones.
4. To roll back, stop conditional retries, drain in-flight transactions and
   invalidate all pending approvals. Run
   [disable-failure-tokens.sql](src/sql/disable-failure-tokens.sql) once with
   the same schema settings. It removes the trigger, function, constraint and
   tokens while preserving events. Existing `retry()` and `retryMany()` remain
   available before, during and after a mixed-version deployment.

Resolve either file through the public package export, for example
`require.resolve('@nestarc/outbox/src/sql/enable-failure-tokens.sql')`.

#### Review and execute

Only `OutboxTenantAdminService.forTenant(trustedTenantId)` exposes these methods.
Pass an active Prisma interactive transaction or a PostgreSQL query client
bound to the caller's transaction. The caller owns BEGIN, COMMIT and ROLLBACK.
A query wrapper cannot prove that the connection is in a transaction. Never
pass a pool or a root client. These methods never use the configured Prisma
client as a fallback.

```typescript
const scope = admin.forTenant(trustedTenantId);

// Review in a short transaction. Persist the reviewed fields with the request.
const failure = await prisma.$transaction((tx) => scope.getFailure(tx, eventId));
if (!failure) throw new Error('No eligible failure');
await saveReview(failure.tenantId, failure.id, failure.failureToken);

// Later, load the approved values from the host's locked record.
await prisma.$transaction(async (tx) => {
  const approved = await loadAndAuthorizeReview(tx, trustedTenantId, reviewId);
  const receipt = await findRetryReceipt(tx, approved);
  if (receipt) return receipt;
  // Reject conflicts and hold unknown outcomes without durable protection.
  await requireSafeRedelivery(tx, approved);
  const result = await scope.retryIfUnchanged(
    tx,
    approved.eventId,
    approved.failureToken,
  );
  if (result.outcome === 'conflict') throw new Error('Review again');
  return consumeApprovalAndRecordReceipt(tx, approved);
});
```

The application supplies the review, permission, receiver evidence and receipt
functions. Keep transactions short. Use trusted evidence and enforce the
business key at the receiver even if the sender has just checked for completion.
`getFailure()` returns an `OutboxFailure` with the payload, event type and
failure token, or `null` for an ineligible row. Share only redacted review
fields outside the host. A missing migration, disabled trigger, untracked
failure, wrong tenant or changed state yields no eligible snapshot.
`retryIfUnchanged()` binds tenant, ID, `FAILED` and token in a single UPDATE.
At READ COMMITTED, only one concurrent caller can apply that failure. A zero-row
match returns `{ outcome: 'conflict' }` without revealing other tenants' events.
Malformed UUIDs and database errors throw. Roll back on error and never fall
back to unconditional retry. An `applied` result queues the same ID immediately
on commit and preserves `retry_count`. Delivery remains at least once.

## Tenant policies

Tenant IDs are validated before any outbox SQL runs. They must be strings,
non-empty, and free of leading or trailing whitespace; the package never trims
or repairs them. `tenantId: undefined` is treated as absent and falls back to
the provider. `tenantId: null` is rejected. Use the explicit global-event escape
hatch when an event intentionally belongs to no tenant:

```typescript
await outbox.emit(tx, new CatalogRebuiltEvent(), {
  tenantScope: 'global',
});
```

| Policy          | Explicit `tenantId`                 | No explicit `tenantId`                     | No resolved tenant |
| --------------- | ----------------------------------- | ------------------------------------------ | ------------------ |
| `optional`      | Used as-is; provider is not queried | Uses `provider.getTenantId()` when present | Stores `NULL`      |
| `required`      | Used as-is; provider is not queried | Uses `provider.getTenantId()` when present | Rejects            |
| `require-match` | Must exactly match the provider     | Uses `provider.getTenantId()`              | Rejects            |

`tenantScope: 'global'` deliberately stores `NULL` under every policy and does
not query the provider. It cannot be combined with `tenantId`.

If `LocalTransport` receives a record with `tenantId` and the provider implements `runWithTenant()`, local handlers run inside that tenant context.

Run manual `poll()` calls outside a tenant request. A global record has no
tenant to restore, so the caller's ambient context can still be visible to
handlers. Use `tenantScope: 'global'` for intentionally global follow-up events.

## Observability Hooks

Use hooks for metrics, traces, and diagnostic logs without adding an OpenTelemetry dependency to the package.

```typescript
OutboxModule.forRoot({
  prisma: PrismaService,
  hooks: {
    onDispatchSuccess: ({ eventType, tenantId, durationMs }) => {
      metrics.histogram('outbox.dispatch.duration', durationMs, {
        eventType,
        tenantId,
      });
    },
    onDeadLetter: ({ eventId, error }) => {
      logger.error({ eventId, error }, 'outbox event dead-lettered');
    },
  },
});
```

Hooks receive detached deep snapshots and readonly public context types.
Mutating a snapshot does not change canonical delivery/state data or the values
owned by the emitter caller. Runtime freezing is not promised. Hook errors and
rejections are logged and swallowed so observability failures do not alter
delivery state.

| Observation                         | Exact meaning                                                                                                                                                                                                                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onEmit`                            | The insert and optional `pg_notify` statements were staged successfully in the caller-owned transaction. It runs before that transaction commits, so a later caller error/rollback can leave an `onEmit` observation with no durable outbox row. It is not a commit hook. |
| `onPollStart`                       | A polling cycle began; this does not imply that an eligible event exists or that any delivery succeeded.                                                                                                                                                                  |
| `onDispatchStart`                   | A live claim is about to attempt delivery. It can still find no local handler, fail, lose its lease, or be retried.                                                                                                                                                       |
| `onDispatchSuccess`                 | Delivery returned successfully and the fenced `SENT` transition was stored. It is omitted when the claim was lost. In publisher mode this still does not mean a downstream consumer completed.                                                                            |
| `onDispatchFailure`                 | Delivery threw and the fenced retry or terminal transition was stored.                                                                                                                                                                                                    |
| `onRetryScheduled` / `onDeadLetter` | The corresponding persisted failure transition was stored.                                                                                                                                                                                                                |
| No local handler                    | The row is marked `FAILED`; no success/failure/retry/dead-letter hook is emitted. `onDispatchStart` may already have observed the attempt.                                                                                                                                |
| Hook throw/reject                   | Logged and swallowed; the delivery transition is unchanged.                                                                                                                                                                                                               |

These callbacks are best-effort metrics/tracing observations, not a durable
compliance audit. If an audit fact must commit atomically with a business write,
write an audit row in that same transaction. If it must survive and be consumed
later, emit a separate durable audit event with an idempotent consumer.

## Wakeup and reconnect

If the initial notification client creation, connection, or `LISTEN` query fails
while polling is enabled, the package closes that client, logs the degraded
state, continues with polling, and retries in the background with capped
exponential backoff. Reconnect replaces the old client only after detaching its
listeners when supported and calling `end()`; stale callbacks are ignored even
when a custom client has no listener-removal API. Shutdown cancels pending
reconnect work and closes clients created by an in-flight connection attempt.

Periodic polling is required. `polling.enabled: false` is rejected with `OutboxConfigurationError` (`OUTBOX_INVALID_CONFIGURATION`), even when wakeup is enabled. Notifications are transient and cannot recover a retry due later, an expired lease, or a missed notification by themselves. The scheduler remains responsible for eventual work discovery.

## Retry and Backoff

When a listener throws, the event `retry_count` is incremented and the event is
rescheduled as `PENDING`. That failure transition calculates the delay once and
persists `next_attempt_at` from the PostgreSQL clock. Every poller then uses the
stored due time, so a rolling configuration change cannot move an already
scheduled retry. A null `next_attempt_at` is immediately eligible only for a
never-failed row (`retry_count = 0`). The failure threshold uses the per-record
`max_retries` value stored in the database at emit time.

**Fixed backoff** — the delay between attempts is always `initialDelay` ms.

**Exponential backoff** — the delay doubles on every attempt:

```
delay = min(initialDelay * 2^(retry_count - 1), maxDelay)
```

The retry timing values must be safe integers, `initialDelay` must not exceed
`maxDelay`, and `maxDelay` cannot exceed 2,147,483,647 ms. Invalid values fail
module construction. Exponential calculation checks the cap before exponentiation
so a large persisted retry count cannot overflow into an invalid PostgreSQL
interval.

With the defaults (`initialDelay: 1000`, `maxDelay: 86400000`,
`maxRetries: 5`), the event is attempted up to 5 times. After the first failed
attempt, the retry delays are:
1 s → 2 s → 4 s → 8 s → FAILED

`FAILED` events are kept in the table for observability and can be reprocessed
with `OutboxOperatorService.retry()` or `retryMany()`.

For delivery exceptions, Outbox escapes NUL characters as the two printable
characters `\0` in `last_error` and uses `Unprintable error` when string
conversion fails. These failures follow the usual retry policy. A hook error
alone never consumes a delivery attempt.

## Multi-Instance Safety

When multiple application instances run against the same database (horizontal scaling, rolling deployments), each record is claimed on demand using `SELECT ... FOR UPDATE SKIP LOCKED`, a private claim token, and an expiring lease.

- A poller claims only the next record immediately before starting its callback. It does not hold a batch of unstarted claims.
- The active callback renews its lease. Recovery only returns an expired `PROCESSING` lease to `PENDING`, without spending retry budget.
- After `onDispatchStart`, the worker waits for any in-flight renewal. If it has already lost the claim, it skips the handler or publisher and all completion writes.
- Every completion compares the event id, `PROCESSING` state, claim token, and unexpired lease. A stale callback cannot write `SENT`, retry, or `FAILED` over a newer claimant.

Delivery remains **at least once**, not exactly once. If heartbeat access is lost, the old callback cannot be forcibly cancelled: its eventual database completion is discarded, but external side effects that occurred before lease loss may overlap with a later retry. Publisher and handler side effects must therefore be idempotent, normally using `record.id` or an application-defined stable key.

## Delivery Contract and Duplicate Handling

Polling is the durable source of truth for both delivery modes. Local handlers and
publisher callbacks are delivery attempts inside that polling loop, so all three
paths have **at-least-once** semantics.

| Contract                  | Meaning                                                                                                                                                                                 |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transactional persistence | When `emit()` uses the same transaction as the business write, both commit or both roll back.                                                                                           |
| Claim isolation           | `SKIP LOCKED`, claim tokens, and renewable leases prevent a healthy active claim from being completed by another poller. They do not make external side effects exactly once.           |
| Local `SENT`              | Every registered local handler returned successfully and the fenced `SENT` update was stored. An earlier handler may already have produced a side effect before a later handler failed. |
| Publisher `SENT`          | The publisher callback resolved and the fenced `SENT` update was stored. It does not mean that a downstream broker consumer or Jobs handler completed.                                  |
| `idempotency_key`         | Application metadata carried with the record. The package does not enforce uniqueness or deduplicate producers or consumers with it.                                                    |
| `partition_key`           | Routing metadata for a custom publisher. It does not serialize claims or provide partition, aggregate, or global FIFO.                                                                  |
| Ordering                  | Strict global, aggregate, and partition FIFO are not guaranteed. Retries, multiple pollers, and callback duration can change observation order.                                         |

The claim query's `ORDER BY created_at`, an aggregate lookup index, and rows
returned by `UPDATE ... RETURNING` do not create a serialization boundary.
Events emitted in one transaction can share the same PostgreSQL timestamp;
concurrent pollers may claim different eligible rows, and callback completion
can invert claim order. Strict aggregate/partition FIFO is not implemented.

Duplicates can occur in these windows:

- A local callback or broker publish succeeds, then the process stops before the
  `SENT` update. The expired claim is recovered and the whole delivery attempt runs
  again.
- Local handlers run sequentially. If one handler succeeds and a later handler
  fails, retry starts again from the first handler.
- If heartbeat access is lost, the lease can expire while the old callback is
  still running. Fencing rejects its late database completion, but cannot undo or
  cancel an external side effect; that side effect can overlap a new attempt.

Make each handler and publisher safe to repeat. A common pattern is to use
`context.eventId` (the same value as `record.id`) as a durable consumer key and
couple the dedupe write atomically with the consumer side effect:

```typescript
@OnOutboxEvent(OrderCreatedEvent)
async handleOrderCreated(
  payload: { orderId: string },
  context: OutboxHandlerContext,
) {
  await this.idempotencyStore.runOnce(context.eventId, async () => {
    await this.orders.applyCreated(payload.orderId);
  });
}
```

An application-defined stable key can be used instead when multiple outbox records
represent the same logical operation. Storing a value in `idempotency_key` only
transports that key; the consumer still owns durable deduplication and its atomicity
boundary.

## Graceful Shutdown

**Since 0.4.1:** `OutboxPoller` and `OutboxStopOptions` are exported from the
package root, and the poller is exported by both module registration paths.
Version 0.4.0 does not expose this API.

For a transport that shuts down in `onModuleDestroy` (including `@nestarc/jobs`),
stop Outbox before entering Nest's shutdown lifecycle:

```typescript
import { OutboxPoller } from '@nestarc/outbox';

async function closeApplication() {
  await app.get(OutboxPoller).stop({ timeoutMs: 30_000 });
  await app.close();
}
```

Use this function for programmatic closes and a single application-owned signal
handler. Do not also register `app.enableShutdownHooks()` for the same signals:
that independent close path can destroy Jobs before the producer drains.
`stop()` permanently fences new polls (including notification wakeups), drops
queued reruns, and waits for in-flight claims, publisher callbacks, heartbeats
and fenced completion writes. Claims acquired during stop are released without
consuming a delivery retry. The listener connection closes during `app.close()`;
its notifications cannot restart a stopped poller.

The default deadline is 30 seconds; `timeoutMs` must be a positive 32-bit integer.
`OUTBOX_SHUTDOWN_INCOMPLETE` reports the remaining poll/event counts. A timeout
does not cancel the callback: keep its transport and database open, then call
`stop()` again to await settlement. Concurrent calls are safe. A stopped poller
cannot be restarted; initialize a new application to resume remaining rows.
`onApplicationShutdown()` delegates to `stop()` and rejects on
timeout rather than reporting success. Poll failures during the wait propagate;
after fixing the dependency, another `stop()` can confirm that no callback remains.

For a standalone local-handler application whose dependencies remain open through
`onApplicationShutdown`, Nest's automatic shutdown hooks can invoke this drain:

```typescript
const app = await NestFactory.create(AppModule);
app.enableShutdownHooks();
await app.listen(3000);
```

Calling `app.close()` also runs this lifecycle with the default 30-second deadline.
It cannot establish the required order for a co-located Jobs transport; use the
explicit stop-before-close sequence above in that case.

**Upgrade from 0.4.0:** the old automatic hook logged remaining work and returned
on timeout. In 0.4.1 an incomplete drain rejects with `OutboxShutdownError` instead.
Handle that failure and keep callback dependencies open until settlement, or let
the process supervisor terminate the process for subsequent lease recovery.
Set callback/network timeouts and a termination grace period that accommodates
the application's drain deadline.

After a process crash or event-loop failure stops heartbeats, the claim becomes recoverable when `lease_expires_at` passes. Recovery runs every tenth poll cycle and does not increment `retry_count`. A callback that hangs while its event loop and database heartbeat remain healthy cannot be distinguished from legitimate long work; an application-level timeout and process supervision must handle that case.

## Schema diagnostics and upgrades

The unified upgrade adds v0.2 metadata plus claim ownership, lease, persisted
retry scheduling, admin cursor/retention indexes, and current CHECK
constraints. It validates existing rows and fails if it finds a negative
retry count, a non-positive retry limit, a non-object payload/headers value, or
claim metadata attached to a non-`PROCESSING` row. Repair or quarantine those
rows explicitly before retrying the migration; the runtime will not dispatch
them silently. Index replacement and CHECK validation can acquire locks, so
schedule a maintenance window for large tables.

At Nest initialization the package checks the `outbox_events` table selected
by the connection's `search_path`. It checks columns, required indexes and
constraints on that same table, including a valid primary key on `id` alone.
The primary key name can vary. An old or incomplete database fails before polling
with `OutboxSchemaError` (`OUTBOX_SCHEMA_MISMATCH`), including
`requiredVersion`, the detected `actualVersion`, and missing objects. This is a
diagnostic check. For a new database, apply `src/sql/create-outbox-table.sql`.
If the primary key is missing, check for null or duplicate IDs and restore
`PRIMARY KEY (id)` before restarting. No migration is required for an intact
0.3.0 schema.
