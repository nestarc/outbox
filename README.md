# @nestarc/outbox

[![npm version](https://img.shields.io/npm/v/@nestarc/outbox.svg)](https://www.npmjs.com/package/@nestarc/outbox)
[![license](https://img.shields.io/npm/l/@nestarc/outbox.svg)](https://github.com/nestarc/outbox/blob/main/LICENSE)

**Transactional outbox for NestJS, Prisma, and PostgreSQL.** Save an order and its event in one transaction. Deliver the event to a NestJS handler or a message broker after commit.

If your API crashes between saving an order and sending its confirmation, the next worker can still find the event. The key is passing the **same Prisma transaction** to both writes.

```typescript
const createdOrder = await prisma.$transaction(async (tx) => {
  const order = await tx.order.create({ data: dto });
  await outbox.emit(tx, new OrderCreatedEvent(order.id, order.total));
  return order;
});
```

If the transaction rolls back, neither row survives. After commit, a worker polls PostgreSQL and retries failed deliveries. Delivery is **at least once**, so the receiver must handle repeats.

Start with a [local handler](#quick-start) to process events inside NestJS without a broker. If you already use a broker, [connect a publisher](#custom-transport) and keep the same transaction code.

[Run the demo](#run-the-demo) · [Benchmarks](#benchmarks) · [Add to an existing app](#installation) · [Check compatibility](#compatibility-evidence) · [Upgrade](#upgrading-to-040) · [API reference](USAGE.md)

## Run the demo

The [sample app](examples/quick-start/README.md) records an order confirmation in a temporary PostgreSQL 16 database, then repeats the consumer operation to check for duplicates. It runs without an email service, broker or local `psql` installation.

Use Node 22 or 24, npm, Git and Docker Compose. Run this block in Bash or Zsh with local port `5434` free. It removes the temporary database when the demo exits.

The commands require the `v0.5.0` Git tag and npm package. To test a checkout before publication, follow the [local tarball instructions](examples/quick-start/README.md#copy-and-run).

```bash
(
  set -e
  git clone --depth 1 --branch v0.5.0 https://github.com/nestarc/outbox.git outbox-demo
  cd outbox-demo/examples/quick-start
  npm install --strict-peer-deps
  docker compose -p outbox-quick-start up -d --wait
  trap 'docker compose -p outbox-quick-start down' EXIT
  export DATABASE_URL='postgresql://example:example@127.0.0.1:5434/outbox_quick_start'
  npm run prisma:generate
  npm run db:prepare
  npm run build
  npm start
)
```

Look for these values with fresh IDs in the output.

```json
{
  "orderId": "<order UUID>",
  "eventId": "<event UUID>",
  "status": "SENT",
  "confirmations": 1,
  "duplicateReplay": "ignored"
}
```

The [order service](examples/quick-start/src/order.service.ts) saves the event. The [confirmation handler](examples/quick-start/src/order-confirmation.listener.ts) saves the confirmation and a unique receipt for the event ID in one transaction. On replay, the handler finds the receipt and skips the second write.

## Installation

For an existing app, start with **Node 22 or 24**, NestJS, `reflect-metadata` and a working **PostgreSQL** connection through Prisma. Match the Prisma CLI and `@prisma/client` versions (5, 6 or 7). Pick the install command for your NestJS version.

| NestJS | Install                                           |
| ------ | ------------------------------------------------- |
| 10     | `npm install @nestarc/outbox @nestjs/schedule@4`  |
| 11     | `npm install @nestarc/outbox @nestjs/schedule@5`  |
| 12     | `npm install @nestarc/outbox @nestjs/schedule@12` |

**Prisma 7** also needs `npm install @prisma/adapter-pg@7 pg` and a [client configured with `PrismaPg`](USAGE.md#prisma-7-client). Outbox uses your existing client and pool. With Prisma 5 or 6 and the native engine, ordinary polling works without `pg`.

## SQL migration

Already have an outbox table? Check the [upgrade steps](#upgrading-to-040) first.

For a **new outbox**, export `DATABASE_URL` in your shell using a PostgreSQL URL accepted by `psql`. Target the same database and schema your app writes to. Run the bundled SQL from your project directory before starting Nest.

<!-- packed-example:sql-create:start -->

```bash
OUTBOX_SQL=$(node -p "require.resolve('@nestarc/outbox/src/sql/create-outbox-table.sql')")
psql "${DATABASE_URL:?Set DATABASE_URL}" -v ON_ERROR_STOP=1 -f "$OUTBOX_SQL"
```

<!-- packed-example:sql-create:end -->

This creates `outbox_events`, its indexes and constraints. Keep it out of `schema.prisma` and review schema synchronization plans for accidental drops. Outbox checks the schema at startup and raises `OUTBOX_SCHEMA_MISMATCH` if required objects are missing.

See the [PostgreSQL installation guide](https://nestarc.dev/packages/outbox/installation) for deployment options.

## Quick start

The following integration sends an order confirmation through a local handler. It assumes your app supplies `PrismaService`, an `Order` model with a string ID, and an `EmailService`. Import application classes from their locations in your project.

### 1. Define the event

Choose a stable event type. The default payload contains the event's own enumerable fields, so keep them JSON-compatible.

<!-- packed-example:event:start -->

```typescript
import { OutboxEvent } from '@nestarc/outbox';

export class OrderCreatedEvent extends OutboxEvent {
  static readonly eventType = 'order.created';

  constructor(
    public readonly orderId: string,
    public readonly total: number,
  ) {
    super();
  }
}
```

<!-- packed-example:event:end -->

### 2. Save the order and event together

Here `CreateOrderDto` contains `total: number`, `tenantId: string` and `requestId: string`. The order model accepts these fields. Resolve the tenant from trusted application context.

<!-- packed-example:emit:start -->

```typescript
import { Injectable } from '@nestjs/common';
import { OutboxEmitter } from '@nestarc/outbox';

@Injectable()
export class OrderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxEmitter,
  ) {}

  async createOrder(dto: CreateOrderDto) {
    return this.prisma.$transaction(async (tx) => {
      const order = await tx.order.create({ data: dto });
      await this.outbox.emit(tx, new OrderCreatedEvent(order.id, order.total), {
        tenantId: dto.tenantId,
        aggregateType: 'Order',
        aggregateId: order.id,
        headers: { source: 'orders-api' },
      });
      return order;
    });
  }
}
```

<!-- packed-example:emit:end -->

Pass `tx` to `emit()` and let errors escape the transaction callback so Prisma rolls back both writes. The third argument is optional. Here `aggregateId` lets you find the event by order ID. See [metadata and batch writes](USAGE.md#event-metadata) for `emitMany()` and routing fields.

### 3. Handle the event after commit

Use `context.eventId` as a stable key across retries. Your email service or provider must remember that key and prevent duplicate sends.

<!-- packed-example:handler:start -->

```typescript
import { Injectable } from '@nestjs/common';
import { OnOutboxEvent, type OutboxHandlerContext } from '@nestarc/outbox';

@Injectable()
export class OrderNotificationListener {
  constructor(private readonly emailService: EmailService) {}

  @OnOutboxEvent(OrderCreatedEvent)
  async handleOrderCreated(
    payload: { orderId: string; total: number },
    context: OutboxHandlerContext,
  ) {
    await this.emailService.sendOrderConfirmation(payload.orderId, {
      idempotencyKey: context.eventId,
    });
  }
}
```

<!-- packed-example:handler:end -->

### 4. Register the module and handler

Export `PrismaService` from a [global `PrismaModule`](examples/quick-start/src/prisma.module.ts) for `forRoot()`. If your Prisma module is scoped to its imports, use [async registration](#async-registration).

<!-- packed-example:local:start -->

```typescript
import { Module } from '@nestjs/common';
import { OutboxModule } from '@nestarc/outbox';

@Module({
  imports: [
    PrismaModule,
    OutboxModule.forRoot({
      prisma: PrismaService,
    }),
  ],
  providers: [OrderService, OrderNotificationListener, EmailService],
})
export class AppModule {}
```

<!-- packed-example:local:end -->

Use singleton handlers and finish their setup in `onModuleInit()`. Keep the worker and its dependencies independent of request scope. See [worker configuration](USAGE.md#configuration).

## Verify delivery

Start your Nest app. Call the service once from a controller or integration test with an injected `OrderService`. Use a test recipient or a recording email service.

```typescript
const order = await orderService.createOrder({
  total: 4200,
  tenantId: 'tenant-1',
  requestId: 'request-1',
});
console.log(order.id);
```

Replace `<order ID>` with the printed ID. By default the worker polls every five seconds and processes up to 100 events per cycle.

```sql
SELECT id, status, retry_count, next_attempt_at, last_error
FROM outbox_events
WHERE event_type = 'order.created' AND aggregate_id = '<order ID>'
ORDER BY created_at DESC
LIMIT 1;
```

| Result       | What to check                                                                                                           |
| ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `SENT`       | The local handler returned successfully. Check your email service for a confirmation keyed by the event ID.             |
| `PENDING`    | Wait for the next poll. After a failure, check `next_attempt_at` and `last_error`.                                      |
| `PROCESSING` | A worker claimed the event. If it stays here, inspect the handler and [lease recovery](USAGE.md#multi-instance-safety). |
| `FAILED`     | Read `last_error`. A missing handler fails immediately. Check the provider registration and event type.                 |
| No row       | Check the order ID, database and transaction outcome. A rollback should leave neither row.                              |

To test rollback in a development database, throw an error just after `await this.outbox.emit(...)` inside the transaction. Verify that neither the order nor its event exists and the handler never runs.

## Benchmarks

**If 95% of events must reach a handler within one second**, both 250 ms polling and [LISTEN/NOTIFY](#postgresql-listennotify-wakeup) met that target here. The default five-second timer took up to three cycles to clear a burst of 250 events.

These are medians of three local runs on 2026-12-17 using a packed **0.4.1 checkout with the fixes for 0.4.2**. The host was an Apple M1 Pro running Node 24, NestJS 11, Prisma 7 and Docker PostgreSQL 16.16. Each order produced one 1 KiB event.

| What to budget for | Measured result |
| --- | --- |
| Order transaction | Adding `emit` cost **0.52 ms** at the median of paired writes. Transaction p95 rose from **1.49 to 2.38 ms** across 300 pairs per run. |
| Local delivery | At 10 events/s, p95 from commit acknowledgement to handler entry was **4.70 s** by default, **234 ms** with 250 ms polling and **5.46 ms** with notifications. The handler did no external work. Notifications use an extra connection. |
| Burst recovery | With default settings, one worker completed **100 → 100 → 50** events. The last reached `SENT` **15.11 s** after commit acknowledgement. |
| Database cost | With 5,000 retained rows, writing and delivering 300 events raised WAL from **169 to 4,593 bytes/order** and PostgreSQL container CPU time from **47 to 318 ms** for the batch. |

**Can one worker keep up?** A separate test used 25 ms polling and a simulated publisher that waited 10 ms per event. Each rate ran for 10 seconds. The queue stayed near zero at 20/s and grew throughout every 80/s and 150/s run.

| Target events/s | Completed/s during load | Outstanding at 10 s | Time to finish after load stopped |
| ---: | ---: | ---: | ---: |
| 20 | 19.9 | 1 | 23 ms |
| 80 | 73.2 | 67 | 1.03 s |
| 150 | 74.4 | 754 | 11.24 s |

At 150/s the generator skipped 0–4 writes per run at its concurrency limit. Every admitted event eventually reached `SENT`. With 500 events already queued, **1 / 2 / 4 workers** completed **66 / 142 / 282 events/s**. They shared one Node process and Prisma pool. Test your own broker and database before sizing a deployment.

**Plan for replay.** In a separate crash test the replacement worker recorded `SENT` **533 ms** after process exit with a shortened **400 ms lease**. The default lease is **five minutes**. Two delivery attempts produced one receipt because the receiver enforced a unique event ID.

[Full results and retry timings](https://github.com/nestarc/outbox/blob/main/bench/results/2026-12-17.md) · [Raw measurements](https://github.com/nestarc/outbox/blob/main/bench/results/2026-12-17.json) · [Reproduce with Docker](https://github.com/nestarc/outbox/tree/main/bench)

## Delivery contract and duplicate handling

Choose how each worker delivers the events it claims. Workers reading the same table compete for rows. Keep their delivery configuration consistent.

| Mode              | What runs                                                        | What `SENT` means                                                                                  |
| ----------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `local` (default) | All registered `@OnOutboxEvent()` handlers run in sequence.      | Every handler returned successfully and Outbox recorded completion.                                |
| `publisher`       | Your [custom transport](#custom-transport) publishes the record. | The publisher resolved and Outbox recorded completion. A downstream consumer may still be working. |

Before going to production, plan for three cases.

- **Duplicate delivery.** A worker can stop after a side effect succeeds but before recording `SENT`. If a later handler fails, retries also repeat earlier handlers. Deduplicate each consumer with `context.eventId` or `record.id`. The `idempotencyKey` field carries metadata only.
- **Concurrent workers.** PostgreSQL row locks, claim tokens and renewable leases protect ownership. Retries and parallel work can change delivery order. `partitionKey` is a routing hint and does not enforce FIFO.
- **Shutdown.** Enable `app.enableShutdownHooks()` for a standalone worker whose dependencies stay available through shutdown. If a transport closes early, explicitly [stop the poller before closing Nest](USAGE.md#graceful-shutdown).

### Recover a failed event

Delivery defaults to five attempts with exponential backoff. After a terminal failure, fix the cause and check the receiver's durable result. An earlier delivery can still commit after an empty lookup. [Check whether redelivery is safe](USAGE.md#when-the-receiver-outcome-is-uncertain) before you [retry one event by ID](https://nestarc.dev/guide/retry-failed-outbox-events).

Use `OutboxOperatorService` for authorized operators. For tenant-facing actions, inject `OutboxTenantAdminService` and call `forTenant(tenantId)` with a trusted tenant ID. The [admin API](USAGE.md#admin-and-dlq-api) also supports health checks and retention.

If a retry requires approval for a particular failure, enable [conditional tenant retry](USAGE.md#conditional-tenant-retry). Review with `getFailure(tx, eventId)` and call `retryIfUnchanged(tx, eventId, failureToken)` in the same transaction as the approval receipt. A later failure invalidates the previous review.

[Outbox Console](https://nestarc.dev/products/outbox-console/?src=github) provides an optional self-hosted UI with tenant permissions and retry history.

## Configuration

The default local setup needs only Prisma. Add the options that match your application.

### Async registration

Use `forRootAsync()` to inject an existing Prisma service without making its module global.

```typescript
OutboxModule.forRootAsync({
  imports: [PrismaModule],
  inject: [PrismaService],
  useFactory: (prisma: PrismaService) => ({ prisma }),
});
```

Keep `transport`, `tenantProvider` and `isGlobal` at the top level. Put runtime settings such as `polling.interval` and `tenancy.policy` in the factory result. Import the modules that export each provider's dependencies.

<details>
<summary>Combine configuration, tenant context and a Kafka publisher</summary>

This example uses the [tenant provider](#tenancy) and [publisher](#custom-transport) below. The application modules export `PrismaService`, `ConfigService`, `TenantContext` and `KafkaProducer`. The configuration service returns a numeric interval in milliseconds.

<!-- packed-example:async:start -->

```typescript
OutboxModule.forRootAsync({
  imports: [PrismaModule, ConfigModule, TenantContextModule, KafkaModule],
  useFactory: (config: ConfigService, prisma: PrismaService) => ({
    prisma,
    polling: { interval: config.get('OUTBOX_POLL_INTERVAL') },
    delivery: { mode: 'publisher' },
    tenancy: { policy: 'required' },
  }),
  inject: [ConfigService, PrismaService],
  tenantProvider: RequestTenantProvider,
  transport: KafkaTransport,
  isGlobal: true,
});
```

<!-- packed-example:async:end -->

</details>

### Custom transport

To publish to a broker, keep your producer code and provide an `OutboxPublisher`. Resolve `publish()` only after the producer acknowledges the send. Forward `record.id` so consumers can recognize retries. Publisher mode runs without local handlers.

```typescript
OutboxModule.forRoot({
  prisma: PrismaService,
  delivery: { mode: 'publisher' },
  transport: KafkaTransport,
});
```

For this registration, global modules must export both `PrismaService` and `KafkaProducer`. For scoped dependencies use [async registration](#async-registration).

<details>
<summary>Kafka publisher with event identity, routing and tracing headers</summary>

<!-- packed-example:publisher:start -->

```typescript
import { Injectable } from '@nestjs/common';
import type { OutboxPublisher, OutboxRecord } from '@nestarc/outbox';

@Injectable()
export class KafkaTransport implements OutboxPublisher {
  constructor(private readonly kafka: KafkaProducer) {}

  async publish(record: OutboxRecord): Promise<void> {
    const headers = Object.fromEntries(
      Object.entries(record.headers).filter(
        ([key]) => !key.toLowerCase().startsWith('outbox-'),
      ),
    );

    await this.kafka.send({
      topic: record.eventType,
      messages: [
        {
          key: record.partitionKey ?? record.aggregateId ?? record.id,
          value: JSON.stringify(record.payload),
          headers: {
            ...headers,
            'outbox-event-id': record.id,
            'outbox-event-type': record.eventType,
            'outbox-occurred-at': record.occurredAt.toISOString(),
            ...(record.tenantId === null
              ? {}
              : { 'outbox-tenant-id': record.tenantId }),
            ...(record.aggregateType === null
              ? {}
              : { 'outbox-aggregate-type': record.aggregateType }),
            ...(record.aggregateId === null
              ? {}
              : { 'outbox-aggregate-id': record.aggregateId }),
            ...(record.partitionKey === null
              ? {}
              : { 'outbox-partition-key': record.partitionKey }),
            ...(record.correlationId === null
              ? {}
              : { 'outbox-correlation-id': record.correlationId }),
            ...(record.causationId === null
              ? {}
              : { 'outbox-causation-id': record.causationId }),
            ...(record.idempotencyKey === null
              ? {}
              : { 'outbox-idempotency-key': record.idempotencyKey }),
          },
        },
      ],
    });
  }
}
```

<!-- packed-example:publisher:end -->

`KafkaProducer` is an adapter supplied by your application. This example reserves `outbox-*` headers, drops conflicting caller headers regardless of case, and omits null metadata. Consumers still own authorization and deduplication.

</details>

Legacy publishers may implement `dispatch(record, handlers)`. Outbox supplies an empty handler list. A `LocalTransport` subclass must override `dispatch()` or implement `publish()` for publisher mode.

### Tenancy

Pass a trusted `tenantId` directly to `emit()` or resolve it from a provider. Choose [`optional`, `required` or `require-match`](USAGE.md#tenant-policies). Omitting the ID falls back to the provider. Use `tenantScope: 'global'` for a global event. An explicit `tenantId: null` is invalid.

<details>
<summary>Restore tenant context with AsyncLocalStorage</summary>

Have your authentication layer enter the validated tenant context. During local delivery, `runWithTenant()` restores the persisted tenant for the handlers.

<!-- packed-example:tenant-provider:start -->

```typescript
import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable } from '@nestjs/common';
import type { OutboxTenantProvider } from '@nestarc/outbox';

@Injectable()
export class TenantContext {
  readonly storage = new AsyncLocalStorage<string>();
}

@Injectable()
export class RequestTenantProvider implements OutboxTenantProvider {
  constructor(private readonly context: TenantContext) {}

  getTenantId(): string | undefined {
    return this.context.storage.getStore();
  }

  runWithTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
    return this.context.storage.run(tenantId, fn);
  }
}

export { RequestTenantProvider as TenantContextProvider };
```

<!-- packed-example:tenant-provider:end -->

Export `TenantContext` from `TenantContextModule` for [async registration](#async-registration). For the synchronous example below, global modules must export `TenantContext` and `PrismaService`.

<!-- packed-example:tenant:start -->

```typescript
OutboxModule.forRoot({
  prisma: PrismaService,
  tenancy: {
    provider: TenantContextProvider,
    policy: 'require-match',
  },
});
```

<!-- packed-example:tenant:end -->

</details>

### PostgreSQL LISTEN/NOTIFY wakeup

To reduce the delay between commit and delivery, install `pg` and enable notifications. Each notification wakes the same polling loop. Keep polling enabled for due retries, expired leases and missed notifications.

<details>
<summary>Enable wakeup on the outbox_events channel</summary>

<!-- packed-example:wakeup:start -->

```typescript
OutboxModule.forRoot({
  prisma: PrismaService,
  polling: { interval: 5000 },
  wakeup: {
    enabled: true,
    channel: 'outbox_events',
    connectionString: process.env.DATABASE_URL,
  },
});
```

<!-- packed-example:wakeup:end -->

If LISTEN disconnects, polling continues while the listener reconnects. See [wakeup and reconnect](USAGE.md#wakeup-and-reconnect).

</details>

## Usage and API reference

| Task                                               | Guide                                                                                                             |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Set polling intervals, batch size and retry limits | [Configuration](USAGE.md#configuration) · [Backoff](USAGE.md#retry-and-backoff)                                   |
| Emit batches, route records or trace requests      | [Event metadata](USAGE.md#event-metadata) · [Hooks](USAGE.md#observability-hooks)                                 |
| Inspect, retry or purge events                     | [Admin and DLQ API](USAGE.md#admin-and-dlq-api) · [Tenant policies](USAGE.md#tenant-policies)                     |
| Run multiple workers and deploy safely             | [Delivery guarantees](USAGE.md#delivery-contract-and-duplicate-handling) · [Shutdown](USAGE.md#graceful-shutdown) |
| Connect a queue and signed webhooks                | [BullMQ delivery walkthrough](https://nestarc.dev/guide/async-delivery-workflow)                                  |

## Compatibility evidence

Node 22 is the minimum supported runtime. CI tests Node 22 and 24 against PostgreSQL 16. Other database providers are unsupported. The project has not established a minimum PostgreSQL version.

| Node  | NestJS  | Schedule | Prisma | PostgreSQL checks                            |
| ----- | ------- | -------- | ------ | -------------------------------------------- |
| 22    | 10.4.22 | 4.1.2    | 5.22.0 | Source and installed package                 |
| 22    | 10.4.22 | 4.1.2    | 6.19.3 | Source and installed package                 |
| 22/24 | 11.2.3  | 5.0.1    | 7.10.0 | Source on both, installed package on Node 22 |
| 22/24 | 12.0.1  | 12.0.1   | 7.10.0 | Source and installed package on both         |

These are the combinations CI checks within the declared peer ranges. Node 26 runs only as an allowed-failure canary and is outside the supported matrix.

## Upgrading to 0.5.0

The existing 0.4.x schema and manual retries keep working. For [conditional tenant retries](USAGE.md#conditional-tenant-retry), apply the optional failure-token migration once before accepting approvals. A failure already in the queue at migration time remains eligible for manual retry only.

Admin reads, date filters and `purgeSent()` now honor absolute timestamps across PostgreSQL session time zones. Review any application-side offset adjustments before enabling scheduled purges.

## Upgrading to 0.4.0

**The 0.4.x line uses the 0.3.0 database schema.** If your table already has that schema, you can keep it. For 0.1.x or 0.2.x databases, [upgrade the schema first](#upgrading-to-030).

- Keep periodic polling enabled. `polling.enabled: false` raises `OUTBOX_INVALID_CONFIGURATION` even when notifications are enabled.
- Discard saved v1 `listPage()` cursors and start from page one. Cursor v2 preserves PostgreSQL microseconds. Old cursors raise `OUTBOX_INVALID_CURSOR`.
- Check hook, tenant provider and notification settings against the [configuration reference](USAGE.md#configuration).

**From 0.4.0 to 0.4.1**, handle `OutboxShutdownError` when a drain times out. Use the exported `OutboxPoller.stop()` to [drain before closing transport dependencies](USAGE.md#graceful-shutdown).

**From 0.4.1 to 0.4.2**, use singleton event handlers and keep request-scoped dependencies out of the worker. Set `tenantProvider` at the top level of `forRootAsync()`. Startup now checks these settings and the primary key on `outbox_events.id`. The bundled schema needs no migration.

## Upgrading to 0.3.0

For 0.1.x and 0.2.x installations, review the [0.3.0 release guide](https://github.com/nestarc/outbox/blob/v0.3.0/README.md) and plan a maintenance window. Index and constraint changes can lock the table.

1. Choose a [supported runtime](#compatibility-evidence). Stop and drain **all** old pollers before changing the schema. Older workers do not honor claim tokens, leases or persisted retry times.
2. Set `DATABASE_URL` and run the unified upgrade below. Repair any invalid rows it reports before trying again.
3. Update application code before starting the new workers. Follow the checklist below and the [0.4.x changes](#upgrading-to-040).

<!-- packed-example:sql-upgrade:start -->

```bash
OUTBOX_SQL=$(node -p "require.resolve('@nestarc/outbox/src/sql/upgrade-to-current.sql')")
psql "${DATABASE_URL:?Set DATABASE_URL}" -v ON_ERROR_STOP=1 -f "$OUTBOX_SQL"
```

<!-- packed-example:sql-upgrade:end -->

<details>
<summary>Application changes for 0.1.x and 0.2.x users</summary>

- Replace deep imports with the [supported package paths](#supported-package-paths).
- Move `transport`, `tenancy.provider` and `isGlobal` out of async factory results to top-level `transport`, `tenantProvider` and `isGlobal`. Import the modules exporting their dependencies.
- Replace `tenantId: null` with `tenantScope: 'global'`. An undefined tenant falls back to the provider.
- Check `retry()` and `markFailed()` results via `outcome`. Handle `applied`, `not_found`, `conflict` and `lost_claim`. Only `PENDING` events qualify for `markFailed()`.
- Treat callback contexts and records as readonly snapshots. Validate JSON payloads and envelopes. `onEmit` runs before the caller commits.
- `next_attempt_at` persists retry eligibility across configuration changes. Replace the deprecated `stuckThreshold` with `lease.duration`.

See [schema diagnostics and upgrade details](USAGE.md#schema-diagnostics-and-upgrades).

</details>

## Supported package paths

Import runtime values and types from `@nestarc/outbox`. The package exposes four SQL paths.

- [`@nestarc/outbox/src/sql/create-outbox-table.sql`](src/sql/create-outbox-table.sql) for a fresh installation
- [`@nestarc/outbox/src/sql/upgrade-to-current.sql`](src/sql/upgrade-to-current.sql) for an older supported schema
- [`@nestarc/outbox/src/sql/enable-failure-tokens.sql`](src/sql/enable-failure-tokens.sql) to opt in to conditional tenant retries
- [`@nestarc/outbox/src/sql/disable-failure-tokens.sql`](src/sql/disable-failure-tokens.sql) to remove failure tracking after draining conditional retries

Compiled internals in `dist/**` and other migration files are private. Use the documentation shipped with your installed version.

## Executable example checks

The repository's [packed example tests](https://github.com/nestarc/outbox/blob/main/tests/packed-examples/README.md) compile the marked TypeScript snippets from an installed tarball with strict types. They run the Nest app, real PostgreSQL transactions, rollback and delivery with and without `pg`. The tests supply application imports and recording doubles for email and Kafka. They run the bundled SQL through Prisma CLI and verify the [complete demo](examples/quick-start/README.md).

## AI agent usage

[llms.txt](llms.txt) lists the packaged guides, public declarations and SQL assets for coding assistants.

## Ecosystem

Optional integrations include [`@nestarc/tenancy`](https://www.npmjs.com/package/@nestarc/tenancy) for tenant context and [`@nestarc/idempotency`](https://www.npmjs.com/package/@nestarc/idempotency) for request idempotency. Your application connects them to its providers and consumers.

## License

[MIT](./LICENSE)
