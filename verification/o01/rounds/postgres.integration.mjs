import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Logger } from '@nestjs/common';
import { load } from '../frozen/load.mjs';
import { check } from '../paths/check.mjs';
import { counts } from '../paths/compare.mjs';
import { execute } from '../paths/execute.mjs';

function summarize(runs, policy) {
  const stats = counts(runs);
  const steps = runs.flatMap((r) => r.steps);
  const count = (outcome) =>
    steps.filter((s) => s.reply.outcome === outcome).length;
  assert.equal(stats.runs, 44);
  assert.equal(stats.steps, 1714);
  assert.equal(stats.senderWaits, 112);
  assert.equal(stats.receiverWaits, policy === 'D' ? 72 : 0);
  assert.equal(stats.queues, 98);
  assert.equal(stats.staleQueue, policy === 'A' ? 6 : 0);
  assert.equal(stats.duplicate, policy === 'D' ? 0 : 6);
  assert.equal(stats.sent, policy === 'D' ? 41 : 44);
  return {
    ...stats,
    issued: count('FAILED'),
    applied: count('applied'),
    replayed: count('replayed'),
    stale: count('stale'),
  };
}

test('O01-5 / three concurrent operators and repeated failures on two PostgreSQL servers', async (t) => {
  Logger.overrideLogger(false);
  const corpus = load('rounds');
  const execution = await execute(t, corpus.inputs, {
    operators: ['', '2', '3', '4'].flatMap((g) => ['x' + g, 'y' + g, 'z' + g]),
    attempts: ['A', 'B', 'R1', 'R2', 'R3', 'S'],
  });
  await check(t, corpus, execution, summarize);
});
