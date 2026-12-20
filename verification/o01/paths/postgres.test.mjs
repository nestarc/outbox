import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Logger } from '@nestjs/common';
import { load } from '../frozen/load.mjs';
import { hash, jsonl } from '../jsonl.mjs';
import { schedules } from '../model.mjs';
import { check } from './check.mjs';
import { counts } from './compare.mjs';
import { execute } from './execute.mjs';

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

test('O01-4 / Outbox and two PostgreSQL servers match frozen paths', async (t) => {
  Logger.overrideLogger(false); // Injected publish failures are intentional.
  const corpus = load('paths');
  const execution = await execute(t, corpus.inputs);
  await check(
    t,
    corpus,
    execution,
    (runs, policy) => {
      const stats = counts(runs);
      assert.equal(stats.runs, 54);
      assert.equal(stats.steps, 833);
      assert.equal(stats.senderWaits, 24);
      assert.equal(stats.receiverWaits, policy === 'D' ? 55 : 0);
      return stats;
    },
    (raw) => ({ baselineSHA256: baseline(raw) }),
  );
});
