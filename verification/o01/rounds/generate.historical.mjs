import assert from 'node:assert/strict';
import { test } from 'node:test';
import { simulate } from '../model.mjs';
import { compare, observe } from '../paths/compare.mjs';
import { identify } from './coverage.mjs';
import { generate } from './generate.mjs';

const { inputs, expected, summary } = generate();

test('O01-5 / each policy gets the same 44 schedules exactly once', () => {
  assert.equal(summary.runs, 176);
  assert.equal(summary.steps, 6856);
  const paths = inputs.slice(0, 44);
  for (const policy of ['A', 'B', 'C', 'D']) {
    assert.deepEqual(
      inputs.filter((p) => p.policy === policy),
      paths.map((p) => ({ ...p, policy })),
    );
  }
  assert.throws(() => identify(paths.slice(1)), /Missing paths/);
  assert.throws(() => identify(paths.with(0, paths[1])), /Duplicate/);
  assert.throws(
    () => identify(paths.with(0, { commands: paths[0].commands.slice(1) })),
    /unexpected/,
  );
});

test('O01-5 / AnTT agrees with JS, and only a commit consumes an approval', () => {
  for (const [i, input] of inputs.entries()) {
    const { policy, commands } = input;
    const { trace, sender } = simulate(commands, policy, input);
    compare(input, trace.map(observe), expected[i].steps, 'JS vs AnTT');
    for (const [j, { command, sender: s, reply }] of trace.entries()) {
      const [id, op] = command.split('.');
      if (!s.approvals[id]) continue;
      const before = trace[j - 1].sender;
      if (reply.outcome === 'queued') {
        assert.equal(before.prepared, id);
        assert.equal(s.prepared, null);
        assert.equal(before.row.status, 'FAILED');
        assert.equal(before.row.failureToken, reply.receipt.failureToken);
        assert.equal(
          before.approvals[id].failureToken,
          reply.receipt.approvedToken,
        );
        assert.equal(before.approvals[id].consumed, false);
        assert.equal(s.approvals[id].consumed, true);
        assert.deepEqual(s.row, {
          ...before.row,
          status: 'PENDING',
          failureToken: null,
        });
        assert.deepEqual(s.commits, [...before.commits, reply.receipt]);
      } else if (op === 'apply' || op === 'rollback' || op === 'commit') {
        const prepared =
          reply.outcome === 'applied'
            ? id
            : reply.outcome === 'rolledBack'
              ? null
              : before.prepared;
        assert.deepEqual(s, { ...before, prepared });
        if (reply.outcome === 'replayed')
          assert.deepEqual(
            reply.receipt,
            before.commits.find((c) => c.id === id),
          );
      }
    }
    const committed = sender.commits.map((c) => c.failureToken);
    assert.deepEqual(
      committed,
      committed.map((_, i) => 'F' + (i + 1)),
    );
    if (policy !== 'A')
      assert.deepEqual(
        committed,
        sender.commits.map((c) => c.approvedToken),
      );
    assert.equal(sender.prepared, null);
  }
});

test('O01-5 / every contest has two simultaneous waiters and both finish', () => {
  for (const { id, steps } of expected) {
    const pending = new Set();
    let contests = 0;
    for (const { command, reply, prepared } of steps) {
      const [operator, op] = command.split('.');
      if (op !== 'apply') continue;
      if (reply.outcome === 'waiting') {
        assert.ok(prepared && prepared !== operator);
        assert.ok(!pending.has(operator));
        pending.add(operator);
        assert.ok(pending.size <= 2);
        if (pending.size === 2) contests++;
      } else {
        pending.delete(operator);
      }
    }
    assert.equal(pending.size, 0, id);
    assert.equal(contests, id.startsWith('repeat/') ? 3 : 1, id);
  }
});

test('O01-5 / all six lock orders, rollback and retry by the original owner', () => {
  for (const { id, steps } of expected.filter((r) =>
    r.id.startsWith('race/'),
  )) {
    const [, order, aborts] = id.split('/');
    const waiting = steps.filter(
      (s) => s.reply.outcome === 'waiting' && s.command.endsWith('.apply'),
    );
    assert.deepEqual(
      waiting.map((s) => s.command),
      [order[1] + '.apply', order[2] + '.apply'],
    );
    for (const s of waiting) {
      assert.equal(s.prepared, order[0]);
      assert.equal(s.row.failureToken, 'F1');
      assert.equal(s.commits.length, 0);
    }
    const last = steps.at(-1);
    assert.deepEqual(
      last.commits.map((c) => c.id),
      [order[Number(aborts) % 3]],
    );
    assert.equal(last.row.status, 'SENT');
    assert.equal(last.row.retryCount, 2);
    assert.equal(last.effects.length, 1);
  }
});

test('O01-5 / three rounds rotate winners, preserve receipts and make progress', () => {
  for (const { id, steps } of expected.filter((r) =>
    r.id.startsWith('repeat/'),
  )) {
    const [i, j, k] = id.split('/')[1];
    const last = steps.at(-1);
    assert.deepEqual(
      last.commits.map((c) => c.id),
      [i, j + '2', k + '3'],
    );
    assert.deepEqual(
      steps
        .filter((s) => s.reply.outcome === 'replayed')
        .map((s) => s.reply.receipt),
      last.commits,
    );
    assert.equal(last.row.retryCount, 4);
    assert.equal(last.row.status, 'SENT');
    assert.equal(last.first.result, 'result-S');
  }
});

test('O01-5 / only policy A lets an old review requeue F4 after rollback', () => {
  for (const { id, policy, steps } of expected.filter((r) =>
    r.id.startsWith('mixed/'),
  )) {
    const g = id.split('/')[1].split('-')[0];
    const release = steps.findIndex((s) => s.command === 'x4.rollback');
    assert.deepEqual(
      steps.slice(release - 2, release).map((s) => s.reply.outcome),
      ['waiting', 'waiting'],
    );
    assert.equal(steps[release].row.failureToken, 'F4');
    const outcomes = steps
      .slice(release + 1, release + 7)
      .map((s) => s.reply.outcome);
    assert.deepEqual(
      outcomes,
      policy === 'A'
        ? ['applied', 'queued', 'stale', 'skipped', 'stale', 'skipped']
        : ['stale', 'skipped', 'stale', 'skipped', 'applied', 'queued'],
    );
    const receipt = steps.at(-1).commits.at(-1);
    assert.equal(receipt.failureToken, 'F4');
    assert.equal(receipt.approvedToken, policy === 'A' ? 'F' + g : 'F4');
    assert.equal(steps.at(-1).row.status, 'SENT');
  }
});

test('O01-5 / A can still commit during S after three failed resends', () => {
  for (const { id, policy, steps } of expected.filter((r) =>
    r.id.startsWith('late/'),
  )) {
    const [, content, timing] = id.split('/');
    const last = steps.at(-1);
    const original = timing !== 'rollback';
    const protectedKey = policy === 'D' && original;
    const conflict = protectedKey && content === 'changed';
    assert.equal(last.commits.length, 4);
    assert.equal(last.first.result, original ? 'result-A' : 'result-S');
    assert.equal(
      last.first.fingerprint,
      original && content === 'changed' ? 'h0' : 'h1',
    );
    assert.equal(last.effects.length, original && !protectedKey ? 2 : 1);
    assert.equal(last.row.status, conflict ? 'FAILED' : 'SENT');
    assert.equal(last.row.failureToken, conflict ? 'F5' : null);
    assert.equal(last.row.retryCount, conflict ? 6 : 5);
    if (protectedKey)
      assert.deepEqual(
        steps.at(-2).reply,
        conflict
          ? { outcome: 'conflict' }
          : { outcome: 'recovered', result: 'result-A' },
      );
  }
});
