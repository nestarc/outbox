import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load, assess } from './model.mjs';
const { expected } = load();

test('O01-9 / bounded delivery, recovery and necessary stops', () => {
  assert.deepEqual(assess(expected), {
    deliver: 20,
    recover: 10,
    hold: 10,
    conflict: 10,
    deny: 1,
  });
});
test('O01-9 / reject a policy that denies every eligible path', () => {
  const rejected = structuredClone(expected);
  for (const { trace } of rejected)
    for (const { sender } of trace) {
      sender.queued = 0;
      sender.status = 'FAILED';
      sender.token = 'F1';
      sender.actions = { x: 'manual' };
    }
  assert.throws(() => assess(rejected), /fresh\/direct/);
});
test('O01-9 / queued or SENT alone does not establish progress', () => {
  for (const id of [
    'proven/direct',
    'secondFailure/reissued',
    'prior/lost',
    'recheck/overlap',
  ]) {
    const changed = structuredClone(expected);
    const final = changed.find((run) => run.id === id).trace.at(-1);
    final.receiver.effects = [];
    assert.throws(
      () => assess(changed),
      (e) => e.message.includes(id),
    );
  }
});
test('O01-9 / reject requeue with incomplete evidence and no protection', () => {
  const changed = structuredClone(expected);
  const trace = changed.find((run) => run.id === 'unknown/direct').trace;
  trace.at(-1).sender.queued++;
  trace.at(-1).sender.actions.x = 'queued';
  assert.throws(() => assess(changed), /unknown\/direct/);
});
