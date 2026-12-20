import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Logger } from '@nestjs/common';
import { hash } from '../antt/tools.mjs';
import { schedules, simulate } from '../model.mjs';
import { connect } from '../postgres/fixture.mjs';
import { createReceiver } from '../postgres/receiver.mjs';
import { replay } from '../postgres/replay.mjs';
import { createSender } from '../postgres/sender.mjs';
import { compare, counts, observe } from './compare.mjs';
import { generate, jsonl } from './generate.mjs';
import { createWorker } from './worker.mjs';

// Keep expectations and model decisions out of the database runner.
async function execute(t, inputs) {
  const [source, target] = await Promise.all([
    connect(t, 'sender', ['observer', 'worker', 'x', 'y', 'z']),
    connect(t, 'receiver', ['observer', 'reader', 'A', 'B', 'R', 'S']),
  ]);
  assert.notEqual(source.cluster, target.cluster);
  const { observer, reader, A, B, R, S } = target;
  const driver = createWorker(source.worker);
  const [sender, receiver] = await Promise.all([
    createSender(source, driver),
    createReceiver({ observer, reader, workers: { A, B, R, S } }),
  ]);
  const raw = [];
  try {
    for (const { policy, id, keyAvailable, commands } of inputs) {
      try {
        const trace = await replay(
          sender,
          receiver,
          commands,
          policy,
          keyAvailable,
        );
        raw.push({ policy, id, trace });
      } catch (error) {
        throw new Error(policy + '/' + id + ' ' + error.message, {
          cause: error,
        });
      }
    }
  } finally {
    await Promise.all([driver.close(), receiver.close()]);
  }
  // Fail if the SQL-only O01-2 worker was used, even if its state matches.
  const deliveries = raw.reduce(
    (sum, run) => sum + Object.keys(run.trace.at(-1).sender.observed).length,
    0,
  );
  assert.deepEqual(driver.calls, {
    emitted: inputs.length,
    published: deliveries,
    reported: deliveries,
  });
  return { raw, calls: driver.calls };
}

// Preserve O01-2's original JSONL order and all fields, including the
// auxiliary host/receiver state outside the AnTT projection.
function baseline(raw) {
  const byId = new Map(raw.map((r) => [r.policy + '/' + r.id, r]));
  assert.equal(byId.size, raw.length);
  const original = [];
  for (const policy of ['A', 'B', 'C', 'D']) {
    for (const { id } of schedules()) {
      const run = byId.get(policy + '/' + id);
      assert.ok(run, id);
      original.push(run);
    }
  }
  const digest = hash(jsonl(original));
  assert.equal(
    digest,
    '4056733396061a727f3d3fb2a7071d5d827608f873864cccc4bb4fdd23a480fe',
  );
  return digest;
}

test('O01-4 / Outbox and two PostgreSQL servers agree with AnTT', async (t) => {
  Logger.overrideLogger(false); // Injected publish failures are intentional.
  const { inputs, expected, summary } = generate();
  const { raw, calls } = await execute(t, inputs);
  t.diagnostic('Outbox ' + JSON.stringify(calls));
  assert.equal(raw.length, expected.length);
  const observed = raw.map(({ policy, id, trace }, i) => {
    const { keyAvailable, commands } = inputs[i];
    const steps = trace.map(observe);
    compare(inputs[i], steps, expected[i].steps, 'PostgreSQL vs AnTT');
    const reference = simulate(commands, policy, { keyAvailable });
    compare(inputs[i], trace, reference.trace, 'PostgreSQL vs JS');
    return { policy, id, keyAvailable, steps };
  });
  const evidence = jsonl(observed);
  const full = jsonl(raw);
  const observedSHA256 = hash(evidence);
  assert.equal(observedSHA256, summary.expectedSHA256);
  const policies = {};
  for (const policy of ['A', 'B', 'C', 'D']) {
    const stats = counts(observed.filter((run) => run.policy === policy));
    assert.equal(stats.runs, 54);
    assert.equal(stats.steps, 833);
    assert.equal(stats.senderWaits, 24);
    assert.equal(stats.receiverWaits, policy === 'D' ? 55 : 0);
    t.diagnostic(policy + ' ' + JSON.stringify(stats));
    policies[policy] = stats;
  }
  const result = {
    ...summary,
    calls,
    observedSHA256,
    fullTraceSHA256: hash(full),
    baselineSHA256: baseline(raw),
    policies,
  };
  t.diagnostic('Observation SHA-256 ' + observedSHA256);
  t.diagnostic('Full trace SHA-256 ' + result.fullTraceSHA256);
  if (process.env.O01_TRACE_FILE)
    await writeFile(process.env.O01_TRACE_FILE, evidence, { flag: 'wx' });
  if (process.env.O01_FULL_TRACE_FILE)
    await writeFile(process.env.O01_FULL_TRACE_FILE, full, { flag: 'wx' });
  if (process.env.O01_RESULTS_FILE)
    await writeFile(
      process.env.O01_RESULTS_FILE,
      JSON.stringify(result, null, 2) + '\n',
      { flag: 'wx' },
    );
});
