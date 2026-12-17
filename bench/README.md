# Benchmarking @nestarc/outbox

Start with the [adoption guide](../README.md#benchmarks). The [measured tables](results/2026-12-17.md) and [per-run JSON](results/2026-12-17.json) cover the local build on 2026-12-17. The package still carried version 0.4.1 when we measured the fixes for 0.4.2.

## Applying the reference results

| Decision | Evidence from this run |
| --- | --- |
| Batch ten events in one transaction? | Median transaction time fell from 6.39 ms for ten serial calls to 2.05 ms for `emitMany(10)`. Both included the commit. |
| Can delivery start within 100 ms at p95? | Only notifications met that target among automatic modes. They triggered 101–102 poll cycles including timer polls, compared with 40 for short polling and two by default. Check connection limits and test fallback when the listener disconnects. |
| Will a single worker handle 80 events/s? | With 10 ms simulated publishing, the oldest outstanding event was already 837 ms old after ten seconds. Backlog grew to 52–72 events across the runs. Try more workers with your own publisher and measure the queue over a longer window. |
| How long until a retry or manual intervention? | With a fixed 100 ms delay, a transient failure reached `SENT` on attempt two in 132 ms. A persistent failure reached `FAILED` on attempt three in 256 ms. A crash caused a replay without incrementing the retry counter. |
| Can the database absorb delivery work? | For 300 orders, block writes rose from 2.39 MiB to 8.35 MiB at the median and reached 24.84 MiB in one run. Outbox table and index allocation grew by a median 1.09 MiB. Both cases showed one client session at each endpoint and zero block reads. Check sustained disk throughput and peak connections separately. |

## Reproduce the measurements

Use a checkout with Node 24, npm, Docker and `tar`. From the repository root, run the following commands on an otherwise idle machine.

```sh
npm ci
npm run bench
npm run bench:report
```

The full run takes several minutes. It builds the library, generates the Prisma 7 client, type-checks the suite and unpacks `npm pack` into a temporary consumer. The consumer loads the packed entry point and SQL, with dependencies from the checkout. The launcher starts a disposable `postgres:16-alpine` container on a random loopback port, ignores `DATABASE_URL`, creates a schema per case and stops its own container on exit. No Compose stack or pre-existing table is required.

| Command | Purpose |
| --- | --- |
| `npm run bench:smoke` | Exercise the same paths in CI with smaller data sets and shorter timers. An intentional failure log is expected. Check the exit status. |
| `npm run bench` | Run the full workload three times sequentially and replace `bench/latest.json` on success. |
| `npm run bench -- --bytes 4096 --runs 3 --output bench/4k.json` | Change the payload size and save to a new file. The parent directory must exist. |
| `npm run bench:report -- bench/results/2026-12-17.json` | Recalculate the published tables without running Docker. Omit the file to summarize `bench/latest.json`. |

Full runs accept `--runs` (1–10), `--bytes` (64–65536), `--iterations` (1–10000 producer pairs, default 300) and `--warmup` (0–1000 excluded pairs, default 50). Smoke tests have fixed settings and write `bench/smoke.json`. For smoke tests, use the output only to check correctness.

## What the numbers mean

The reference host was an Apple M1 Pro running macOS arm64, Node 24.11.1, NestJS 11.2.3, Prisma 7.10.0 with `PrismaPg` and pg 8.20.0. PostgreSQL 16.16 ran locally under Docker with `fsync` and `synchronous_commit` on and 128 MB of shared buffers. The standard event payload is 1,024 bytes of JSON with a numeric ID and a compressible string. The fault tests use small control messages.

Summary tables show the median of the corresponding per-run values. Within a run, percentiles use the value at rank `ceil(p × n)` in sorted samples. A reported p95 is therefore the median of three p95s. Events can share a poll cycle, so 100 events do not imply 100 independent observations. Inspect the individual admission counts and the spread in the JSON before making a capacity decision. The environment block includes an image ID, package integrity, and SHA-256 hashes of the packed JavaScript and SQL and of the benchmark TypeScript files. Documentation changes affect package integrity.

### 1. How much latency does one event add to an order write?

[Producer](producer.ts) times the entire Prisma transaction through client acknowledgement. The run alternates which side of each pair goes first to reduce ordering bias. No worker runs during this test.

- `single` compares a single insert into an orders table with an integer primary key against the same write plus event construction and `emit`. Use this pair to budget for the extra database work on the request path. HTTP, authentication and remote database latency are outside the test.
- `eventOnly` restores the original A/B control. Both sides write one outbox row with the same payload. One uses a direct three-column insert with database defaults, the other uses `emit`.
- `ten` restores C and compares ten serial `emit` calls with `emitMany(10)` in one transaction, capped at 100 measured pairs per run. Both arms write ten events without an order.

Sample tuples contain `[beforeMs, afterMs]`. Paired changes are calculated for each pair before computing percentiles. Counts and pending states include warmup writes.

### 2. How long until the handler starts?

[Delivery](delivery.ts) submits 100 order transactions over about 10 seconds with the same staggered schedule per automatic mode. The worker executes a local handler without external I/O. `default` uses the package defaults of 5,000 ms and 100 rows. `short` polls every 250 ms. `notify` enables LISTEN/NOTIFY with the default timer as a fallback and verifies that PostgreSQL has a listener. Compare transaction time and poll counts as well as delivery latency. Wakeup adds a connection and a notification inside the transaction.

- `samples` holds `[ackSinceStartMs, entryMinusAckMs, sentMinusAckMs]`. The start is client-observed transaction completion. Entry is the first line of the handler. The success hook follows the durable `SENT` update. The client may observe an acknowledgement after the handler starts, so signed samples are preserved.
- `polls` holds `[startMs, completions, msToLastCompletion]`. Empty cycles have a null duration. The suite reconciles UUIDs, attempts, success hooks, retries and final database rows.
- Original controls D and E use `poll()` immediately, with a 60-second background timer. `manual` times one event at a time. `manualBatch` times one complete call for 100 prefilled events. These controls exclude normal scheduling delay.

### 3. Can one worker keep up with incoming traffic?

[Load](load.ts) schedules 20, 80 and 150 orders/s in separate 10-second windows. Each order adds one event. A worker polls every 25 ms with batches of up to 100, using a publisher that waits 10 ms per message to simulate an acknowledgement. There is no external broker, network or downstream consumer in this measurement.

Arrivals have fixed time slots. The generator records late slots it missed, writes shed at the four-transaction limit, and writes still in flight at cutoff. `series` records committed, unique `SENT`, backlog and the age of the oldest outstanding event each second. Backlog counts acknowledged commits awaiting completion, including claimed events. Rate uses only completions within the window. Drain time starts at cutoff and ends with the last completion. Latency percentiles include the drain. The final UUID check covers every admitted write, including those committed after cutoff.

### 4. How long does a burst take to clear?

`burst` commits 250 events with `emitMany` just after the worker starts. The maximum acknowledgement-to-`SENT` lag measures time to clear the burst including all timer waits. Arrival just after a poll can cost nearly one full interval before work starts. With a 100-row batch and only a five-second timer, a single worker can start **at most 20 events/s on average** over many full cycles if each batch finishes within the interval. This is a scheduling bound. The faster timer and wakeup experiments use different conditions.

### 5. What does adding workers buy?

[Scaling](load.ts) preloads 500 events, then starts one, two or four independent Nest workers. Each uses the same simulated publisher and polling settings as the load test. Timing runs from the first poll to the last success hook. Workers share a Node event loop and Prisma pool. `sentByWorker` shows the distribution of completed rows. Rerun with your deployment topology before projecting throughput across servers.

### 6. What happens after a failure?

[Fault injection](failures.ts) uses a 25 ms poll, 400 ms lease, 100 ms heartbeat, 100 ms fixed retry delay and three total attempts. It checks a transient failure, permanent failure and an actual child process exit after the receiver commits a receipt but before the worker marks the event `SENT`. A replacement worker must recover the expired claim and encounter the same UUID. A unique key and `ON CONFLICT DO NOTHING` suppress the repeated effect.

Transient and permanent timings begin at the first attempt. Crash timing starts when the parent observes process exit. The expiry-to-replay measurement uses PostgreSQL's clock at both ends. The default lease is **five minutes** and recovery runs every tenth poll. Plan for lease expiry and the subsequent recovery cycle. Keep the receiver idempotent even with a short lease.

### 7. What is the PostgreSQL cost?

[Resource measurement](resources.ts) seeds 5,000 seven-day-old `SENT` rows with 80% assigned to one tenant. The other rows span 64 tenants. A larger payload reduces the history to fit a 16 MiB payload budget. The control writes 300 orders to an empty table. The treatment writes the same number of orders to an equivalent table, adds events and drains them by manual polling in batches of 100. The order count is capped by `--iterations`.

- WAL comes from differences in the cluster's insertion LSN. CPU and block I/O use container-wide cgroup v2 counters. They include background work and measurement overhead. Missing counters are `null`. A zero block read may reflect cached pages.
- Connection counts are snapshots of client sessions before and after each window, excluding the observer. Peak pool usage and the dedicated NOTIFY connection are outside this test.
- PostgreSQL reports allocated table and index bytes before and after delivery. Page reuse, compression, checkpoints and vacuum can change the result. Test your payloads and retention period before budgeting disk space.
