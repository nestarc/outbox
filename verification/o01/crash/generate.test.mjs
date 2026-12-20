import assert from 'node:assert/strict';
import { test } from 'node:test';
import { simulate } from '../model.mjs';
import { compare, observe } from '../paths/compare.mjs';
import { identify } from './coverage.mjs';
import { generate } from './generate.mjs';

const { inputs, expected, summary } = generate();
const policies = ['A', 'B', 'C', 'D'];
function history(policy, id) {
  const input = inputs.find((p) => p.policy === policy && p.id === id);
  assert.ok(input, id);
  return simulate(input.commands, policy, input).trace;
}

test('O01-6 / 53 distinct schedules per policy, including three without a durable key', () => {
  assert.equal(summary.runs, 212);
  assert.equal(summary.steps, 3364);
  const first = inputs.slice(0, 53);
  for (const policy of policies) {
    assert.deepEqual(
      inputs.filter((p) => p.policy === policy),
      first.map((p) => ({ ...p, policy })),
    );
  }
  assert.equal(first.filter((p) => !p.keyAvailable).length, 3);
  assert.throws(() => identify(first.slice(1)), /Missing paths/);
  assert.throws(() => identify(first.with(1, first[0])), /Duplicate/);
  assert.throws(
    () => identify(first.with(0, { ...first[0], keyAvailable: false })),
    /unexpected/,
  );
});

test('O01-6 / AnTT and JS agree on every step including the lease and hidden commits', () => {
  for (const [i, input] of inputs.entries()) {
    const { policy, commands } = input;
    const { trace, sender, receiver } = simulate(commands, policy, input);
    compare(input, trace.map(observe), expected[i].steps, 'JS vs AnTT');
    assert.equal(sender.active, null);
    assert.equal(sender.prepared, null);
    assert.equal(sender.lease, null);
    assert.equal(receiver.owner, null);
    assert.ok(
      Object.values(receiver.attempts).every(
        (tx) => !['open', 'waiting'].includes(tx.state),
      ),
    );
    const tokens = sender.commits.map((c) => c.failureToken);
    assert.equal(new Set(tokens).size, tokens.length);
    if (policy !== 'A')
      assert.deepEqual(
        tokens,
        sender.commits.map((c) => c.approvedToken),
      );
    if (policy === 'D') assert.ok(receiver.commits.length <= 1);
    for (const s of trace) {
      if (/\.(crashBefore|crashAfter|loseReply)$/.test(s.command))
        assert.deepEqual(s.reply, { outcome: 'unknown' });
      if (s.reply.outcome === 'replayed')
        assert.deepEqual(
          s.reply.receipt,
          s.sender.commits.find((c) => c.id === s.command.split('.')[0]),
        );
    }
  }
});

test('O01-6 / a waiting operator takes over only if the first transaction died before commit', () => {
  for (const p of policies)
    for (const fault of ['before', 'after', 'lost']) {
      const race = history(p, 'sender/' + fault + '/race');
      const cut = race[12];
      assert.equal(race[11].reply.outcome, 'waiting');
      assert.equal(cut.sender.prepared, null);
      const committed = fault !== 'before';
      assert.equal(cut.sender.row.failureToken, committed ? null : 'F1');
      assert.equal(cut.sender.commits.length, Number(committed));
      assert.equal(cut.sender.approvals.x.consumed, committed);
      assert.equal(race[13].reply.outcome, committed ? 'stale' : 'applied');
      assert.equal(race[15].reply.outcome, committed ? 'replayed' : 'stale');
      assert.deepEqual(
        race.at(-1).sender.commits.map((c) => c.id),
        [committed ? 'x' : 'y'],
      );
      const retry = history(p, 'sender/' + fault + '/same');
      assert.equal(retry[11].reply.outcome, committed ? 'replayed' : 'applied');
      assert.equal(retry.at(-1).sender.row.status, 'SENT');
      const revoked = history(p, 'sender/' + fault + '/revoked');
      assert.equal(revoked[11].reply.outcome, 'denied');
      assert.equal(
        revoked[13].reply.outcome,
        committed ? 'replayed' : 'denied',
      );
      assert.equal(revoked.at(-1).sender.commits.length, Number(committed));
    }
});

test('O01-6 / consumed F1 receipt survives F2, only A accepts the old unused review', () => {
  for (const p of policies)
    for (const fault of ['after', 'lost']) {
      const trace = history(p, 'generation/' + fault);
      assert.equal(trace[15].reply.receipt.failureToken, 'F1');
      assert.equal(trace[15].sender.row.failureToken, 'F2');
      assert.equal(trace[18].reply.outcome, p === 'A' ? 'applied' : 'stale');
      assert.equal(
        trace.at(-1).sender.commits.at(-1).id,
        p === 'A' ? 'y' : 'z',
      );
      assert.equal(trace.at(-1).sender.row.status, 'SENT');
    }
});

test('O01-6 / losing a reply cannot reveal a committed outcome or prove rollback', () => {
  for (const op of ['crashBefore', 'crashAfter', 'loseReply']) {
    const start = ['A.send', 'A.' + op];
    const { sender, receiver } = simulate([...start, 'A.report'], 'D');
    assert.equal(receiver.commits.length, op === 'crashBefore' ? 0 : 1);
    assert.equal(sender.observed.A, 'unknown');
    assert.equal(sender.row.status, 'PENDING');
    assert.throws(
      () => simulate([...start, 'A.confirmRollback'], 'D'),
      /No rollback proof/,
    );
  }
  for (const fault of ['before', 'after', 'lost']) {
    const trace = history('D', 'unprotected/' + fault);
    assert.equal(trace[13].sender.observed.R, 'unknown');
    assert.equal(trace[17].reply.outcome, 'manual');
    assert.equal(trace.at(-1).sender.row.failureToken, 'F2');
    assert.equal(trace.at(-1).receiver.attempts.S, undefined);
    const current = history('D', 'response/' + fault + '/read');
    assert.equal(
      current[17].reply.outcome,
      fault === 'before' ? 'applied' : 'recovered',
    );
  }
});

test('O01-6 / both replies disappear, a lagging lookup misses the first effect', () => {
  for (const p of policies)
    for (const x of ['after', 'lost'])
      for (const r of ['after', 'lost']) {
        const trace = history(p, 'both/' + x + '/' + r);
        assert.equal(trace[10].sender.commits.length, 1);
        assert.equal(trace[12].receiver.commits.length, 1);
        assert.equal(trace[14].reply.outcome, 'replayed');
        assert.equal(trace[16].reply.outcome, 'unknown');
        assert.equal(trace.at(-1).receiver.commits.length, p === 'D' ? 1 : 2);
        assert.equal(trace.at(-1).sender.row.status, 'SENT');
        if (p === 'D')
          assert.deepEqual(trace.at(-2).reply, {
            outcome: 'recovered',
            result: 'result-R',
          });
      }
});

test('O01-6 / restart preserves a live claim, expiry enables a new claim, SENT stays final', () => {
  for (const { id, policy } of inputs.filter((input) =>
    input.id.startsWith('worker/'),
  )) {
    const trace = history(policy, id);
    const index = trace.findIndex((s) => s.command === 'worker.kill');
    const prior = trace[index - 1].sender;
    const probe = trace.find((s) => s.command === 'worker.probe');
    assert.deepEqual(trace[index].sender, prior);
    assert.deepEqual(probe.sender, prior);
    if (id === 'worker/after-sent') {
      assert.equal(prior.row.status, 'SENT');
      assert.equal(trace.at(-1).receiver.commits.length, 1);
      continue;
    }
    assert.equal(prior.lease, 'live');
    const expiry = trace.findIndex((s) => s.command === 'worker.expire');
    assert.deepEqual(trace[expiry].sender, { ...prior, lease: 'expired' });
    const renewed = trace[expiry + 1].sender;
    assert.equal(renewed.active, 'S');
    assert.equal(renewed.lease, 'live');
    assert.equal(renewed.observed[prior.active], 'unknown');
    assert.deepEqual(renewed.row, prior.row);
    const conflict =
      policy === 'D' &&
      id.startsWith('worker/changed/') &&
      !id.endsWith('/rollback');
    assert.equal(trace.at(-1).sender.row.status, conflict ? 'PENDING' : 'SENT');
    assert.equal(
      trace.at(-1).sender.row.retryCount,
      prior.row.retryCount + Number(conflict),
    );
    if (conflict) assert.equal(trace.at(-2).reply.outcome, 'conflict');
  }
  assert.throws(
    () => simulate(['A.claim', 'S.reclaim'], 'D', { includeLease: true }),
    /not expired/,
  );
});

test('O01-6 / terminating the key owner wakes a blocked insert on either side of COMMIT', () => {
  for (const kind of ['same', 'changed'])
    for (const fault of ['before', 'after', 'lost']) {
      const trace = history(
        'D',
        'receiver/' + kind + '/' + fault + '/during-send',
      );
      assert.equal(trace[9].reply.outcome, 'waiting');
      assert.equal(
        trace[10].receiver.commits.length,
        fault === 'before' ? 0 : 1,
      );
      assert.equal(
        trace[11].reply.outcome,
        fault === 'before'
          ? 'committed'
          : kind === 'same'
            ? 'recovered'
            : 'conflict',
      );
      const { commits } = trace.at(-1).receiver;
      assert.equal(commits.length, 1);
      assert.equal(commits[0].attempt, fault === 'before' ? 'R' : 'A');
    }
});
