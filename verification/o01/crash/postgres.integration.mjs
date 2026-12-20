import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Logger } from '@nestjs/common';
import { load } from '../frozen/load.mjs';
import { check } from '../paths/check.mjs';
import { counts } from '../paths/compare.mjs';
import { execute } from '../paths/execute.mjs';
import { createProcessWorker } from './process.mjs';

function summarize(runs, policy) {
  const stats = counts(runs);
  const steps = runs.flatMap((run) => run.steps);
  const faults = (actor, op) =>
    steps.filter(
      ({ command, reply }) =>
        command.startsWith(actor) &&
        command.endsWith('.' + op) &&
        reply.outcome === 'unknown',
    ).length;
  function outcomes(actors) {
    return Object.fromEntries(
      ['crashBefore', 'crashAfter', 'loseReply'].map((op) => [
        op,
        actors.reduce((n, name) => n + faults(name, op), 0),
      ]),
    );
  }
  assert.equal(stats.runs, 53);
  assert.equal(stats.steps, 841);
  assert.equal(stats.senderWaits, 3);
  assert.equal(stats.receiverWaits, policy === 'D' ? 51 : 0);
  assert.equal(stats.staleQueue, policy === 'A' ? 2 : 0);
  assert.equal(stats.duplicate, { A: 29, B: 29, C: 23, D: 0 }[policy]);
  assert.equal(stats.sent, { A: 52, B: 52, C: 46, D: 36 }[policy]);
  return {
    ...stats,
    sender: outcomes(['x']),
    receiver: outcomes(['A', 'R']),
    replayed: steps.filter((s) => s.reply.outcome === 'replayed').length,
    pending: runs.filter((r) => r.steps.at(-1).row.status === 'PENDING').length,
    failed: runs.filter((r) => r.steps.at(-1).row.status === 'FAILED').length,
  };
}

test('O01-6 / lost replies, terminated DB sessions and SIGKILL of the Outbox poller', async (t) => {
  Logger.overrideLogger(false);
  const corpus = load('crash');
  const execution = await execute(t, corpus.inputs, {
    processWorker: createProcessWorker,
  });
  assert.deepEqual(execution.calls, {
    emitted: 212,
    published: 645,
    reported: 605,
    killed: 44,
    abandoned: 40,
    restarted: 44,
    probes: 800,
    expired: 40,
  });
  await check(t, corpus, execution, summarize);
});
