import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { schedules, simulate } from '../model.mjs';

// Same order, recursive object-key sort and final LF as O01-2 replay.test.mjs.
function canonical(_, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, value[k]]),
  );
}

function observations(traceFile) {
  const lines = [];
  for (const policy of ['A', 'B', 'C', 'D']) {
    for (const { id, commands, keyAvailable } of schedules()) {
      const { trace } = simulate(commands, policy, { keyAvailable });
      lines.push(JSON.stringify({ policy, id, trace }, canonical) + '\n');
    }
  }
  const reference = Buffer.from(lines.join(''));
  const digest = createHash('sha256').update(reference).digest('hex');
  assert.equal(
    digest,
    '4056733396061a727f3d3fb2a7071d5d827608f873864cccc4bb4fdd23a480fe',
  );
  const data = traceFile === undefined ? reference : readFileSync(traceFile);
  assert.ok(data.equals(reference), 'O01-2 JSONL differs from the pinned run');
  const runs = new Map();
  let steps = 0;
  for (const line of data.toString().trimEnd().split('\n')) {
    const { policy, id, trace } = JSON.parse(line);
    const key = policy + '/' + id;
    assert.ok(!runs.has(key), key);
    runs.set(key, trace);
    steps += trace.length;
  }
  assert.equal(runs.size, 128);
  assert.equal(steps, 1748);
  return { digest, runs };
}

// AnTT schedules are fixed independently. The right side records the actual
// requeued failure and the writer of the returned result.
function project({ outcome, failureToken, receipt, result }) {
  switch (outcome) {
    case 'FAILED':
      return 'issued ' + number(failureToken, 'F1', 'F2');
    case 'queued':
      return 'queued ' + number(receipt.failureToken, 'F1', 'F2');
    case 'committed':
    case 'recovered':
      return (
        (outcome === 'committed' ? 'wrote ' : 'recovered ') +
        number(result, 'result-A', 'result-R')
      );
    case 'skipped':
      return 'idle';
    case 'applied':
    case 'stale':
      return outcome;
    default:
      assert.fail('Unexpected projected reply ' + outcome);
  }
}

function number(value, first, second) {
  if (value === first) return 'one';
  assert.equal(value, second);
  return 'two';
}

const timings = [
  ['after-read', 'afterRead', 'x.read'],
  ['after-queue', 'afterQueue', 'x.commit'],
  ['during-send', 'duringSend', 'R.send'],
];

export function evidence(traceFile) {
  const { digest, runs } = observations(traceFile);
  function proof(policy, timing, path, after) {
    const stale = path === 'stalePath';
    const id = stale ? 'stale-f1' : 'same/commit/' + timing;
    const trace = runs.get(policy + '/' + id);
    const failure = 'A.send A.timeout B.send B.rollback B.report ';
    const suffix = stale
      ? 'A.rollback x.approve x.read y.approve x.apply x.commit ' +
        'R.send R.rollback R.report y.read y.apply y.commit'
      : 'x.approve x.read x.apply x.commit R.send R.commit R.report'.replace(
          after,
          after + ' A.commit',
        );
    assert.equal(trace.map((s) => s.command).join(' '), failure + suffix);
    const at = Object.fromEntries(trace.map((s) => [s.command, s]));
    assert.equal(at['x.read'].reply.outcome, 'unknown');
    assert.equal(at['x.read'].receiver.commits.length, 0);
    const { sender, receiver } = trace.at(-1);
    if (stale) {
      const before = at['y.read'].sender;
      assert.equal(before.approvals.y.failureToken, 'F1');
      assert.equal(before.approvals.y.consumed, false);
      assert.equal(before.row.failureToken, 'F2');
      assert.equal(sender.row.status, policy === 'A' ? 'PENDING' : 'FAILED');
      assert.equal(receiver.commits.length, 0);
    } else {
      assert.equal(at['x.read'].receiver.attempts.A.state, 'open');
      assert.equal(
        at['R.send'].reply.outcome,
        policy === 'D' && timing === 'during-send' ? 'waiting' : 'open',
      );
      const writers = policy === 'D' ? ['A'] : ['A', 'R'];
      assert.deepEqual(
        receiver.commits,
        writers.map((attempt) => ({
          tenantId: 'T',
          actionId: 'order-1',
          effectType: 'ship',
          attempt,
          fingerprint: 'h1',
          result: 'result-' + attempt,
        })),
      );
    }
    const queues = [['x', 'F1', 'F1']];
    if (stale && policy === 'A') queues.push(['y', 'F1', 'F2']);
    assert.deepEqual(
      sender.commits.map((c) => [c.id, c.approvedToken, c.failureToken]),
      queues,
    );
    const keep = ['B.report', 'x.apply', 'x.commit'];
    if (stale) keep.push('R.report', 'y.apply', 'y.commit');
    else keep.push('A.commit', 'R.commit');
    const replies = trace
      .filter((s) => keep.includes(s.command))
      .map((s) => project(s.reply));
    const name = 'db_' + timing.replaceAll('-', '_');
    const statement = `${name} : Id (Seq Reply) (replies initial ${path}) [ ${replies.join(', ')} ]\n${name} = refl\n`;
    return { name, statement };
  }
  const stale = (policy) => proof(policy, 'stale', 'stalePath');
  const late = (policy) => timings.map((args) => proof(policy, ...args));
  const guarded = stale('D');
  assert.deepEqual(guarded, stale('B'));
  return {
    digest,
    protectedPaths: [guarded, ...late('D')],
    noToken: [stale('A')],
    noKey: late('C'),
  };
}
