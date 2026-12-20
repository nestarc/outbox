import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './model.mjs';

const { expected } = load();
const path = (id) => expected.find((x) => x.id === id).trace;
const at = (id, cmd) => path(id).find((s) => s.command === cmd);
test('O01-8 / actions, cache and receiver have different commit boundaries', () => {
  assert.equal(expected.length, 18);
  assert.equal(expected.flatMap((r) => r.trace).length, 131);
  for (const { trace } of expected) {
    for (const { sender, receiver } of trace) {
      assert.ok(receiver.effects.length <= 1);
      assert.equal(
        Object.values(sender.actions).filter((x) => x === 'queued').length,
        sender.queued,
      );
      if (sender.status === 'SENT') assert.equal(receiver.effects.length, 1);
    }
  }
});
test('O01-8 / stale owner, failed audit and reissued grant cannot consume approval', () => {
  for (const [id, cmd, reply] of [
    ['expired-lease', 'x.expire', 'lostLease'],
    ['rollback', 'x.rollback', 'rolledBack'],
    ['reissued', 'x.submit', 'STALE_PLAN'],
  ]) {
    const step = at(id, cmd);
    assert.equal(step.reply, reply);
    assert.equal(step.sender.token, 'F1');
    assert.equal(step.sender.actions.x, 'approved');
    assert.equal(step.sender.cached, 0);
    assert.equal(path(id).at(-1).sender.status, 'SENT');
  }
  assert.equal(at('revoked-replay', 'x.submit').reply, 'FORBIDDEN');
  assert.equal(at('conflicting-key', 'y.reuse').reply, 'keyConflict');
});
test('O01-8 / transport replay never changes F2, fresh approval progresses', () => {
  const trace = path('stale-and-fresh');
  const replay = trace.find((s) => s.reply === 'replayed/queued');
  assert.equal(replay.sender.token, 'F2');
  assert.equal(replay.sender.queued, 1);
  assert.equal(trace.at(-1).sender.queued, 2);
  assert.equal(trace.at(-1).receiver.effects.length, 1);
  assert.equal(path('cache-expiry').at(-1).sender.queued, 1);
});
test('O01-8 / late effects survive physical receipt deletion', () => {
  for (const [first, reply] of [
    ['h0', 'conflict'],
    ['h1', 'recovered'],
  ]) {
    const final = path('late-delete-' + first).at(-1);
    assert.equal(final.reply, reply);
    assert.deepEqual(final.receiver.effects, [
      { fingerprint: first, result: 'result-A' },
    ]);
  }
  assert.equal(at('unprotected', 'x.submit').reply, 'manual');
});
