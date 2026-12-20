import assert from 'node:assert/strict';
import { test } from 'node:test';
import { policies, schedules, simulate } from './model.mjs';

const paths = [...schedules()];
const timings = paths.filter(({ id }) => id.includes('/'));
const names = Object.keys(policies);
const failure = ['A.send', 'A.timeout', 'B.send', 'B.rollback', 'B.report'];
const key = { tenantId: 'T', actionId: 'order-1', effectType: 'ship' };
const first = { ...key, attempt: 'A', fingerprint: 'h1', result: 'result-A' };

function run(id, policy = 'D') {
  const path = paths.find((p) => p.id === id);
  return simulate(path.commands, policy, path);
}

function at(trace, command) {
  return trace.findLast((s) => s.command === command);
}

test('O01-1 / 20 timing cases and 12 controls have distinct inputs', () => {
  assert.deepEqual(names, ['A', 'B', 'C', 'D']);
  assert.equal(new Set(paths.map((p) => p.id)).size, 32);
  const inputs = paths.map((p) =>
    JSON.stringify([p.keyAvailable ?? true, p.commands]),
  );
  assert.equal(inputs.length, 32);
  assert.equal(timings.length, 20);
  assert.equal(new Set(inputs).size, 32);
  assert.equal(
    paths.reduce((n, p) => n + p.commands.length, 0),
    437,
  );
  const slots = {
    'before-read': 'x.approve',
    'after-read': 'x.read',
    'after-apply': 'x.apply',
    'after-queue': 'x.commit',
    'during-send': 'R.send',
  };
  for (const { id, commands } of timings) {
    const [content, end, position] = id.split('/');
    assert.equal(
      commands[0],
      content === 'same' ? 'A.send' : 'A.sendOther',
      id,
    );
    assert.equal(
      commands[commands.indexOf('A.' + end) - 1],
      slots[position],
      id,
    );
  }
});

for (const policy of names) {
  test(
    'O01-1 / ' + policy + ' / all schedules and shortest violating prefixes',
    (t) => {
      const counts = {
        stale: 0,
        duplicate: 0,
        recovered: 0,
        conflict: 0,
        manual: 0,
        sent: 0,
      };
      let shortestStale = Infinity;
      let shortestDuplicate = Infinity;
      for (const path of paths) {
        const { commands, id } = path;
        const { trace, sender, receiver } = simulate(commands, policy, path);
        assert.deepEqual(
          trace.map((s) => s.command),
          commands,
          id,
        );
        // Receiver resolution alone cannot acknowledge delivery, and
        // operator decisions and sender commits cannot write the receiver.
        for (let i = 1; i < trace.length; i++) {
          const step = trace[i];
          if (/^[ABRS]\.(commit|rollback)$/.test(step.command)) {
            assert.deepEqual(step.sender, trace[i - 1].sender, id);
          }
          if (/^[xyz]\./.test(step.command)) {
            assert.deepEqual(step.receiver, trace[i - 1].receiver, id);
          }
        }
        assert.equal(sender.prepared, null, id);
        assert.equal(receiver.owner, null, id);
        const failures = new Set();
        for (const c of sender.commits) {
          assert.equal(c.tenantId, 'T', id);
          assert.equal(c.eventId, 'E', id);
          assert.ok(c.failureToken, id);
          assert.equal(sender.approvals[c.id].consumed, true, id);
          assert.equal(
            sender.approvals[c.id].failureToken,
            c.approvedToken,
            id,
          );
          failures.add(c.failureToken);
        }
        // P02 counts the actual failed row, even if the approval was stale.
        assert.equal(failures.size, sender.commits.length, id);
        for (const {
          attempt,
          fingerprint,
          result,
          ...identity
        } of receiver.commits) {
          assert.deepEqual(identity, key, id);
          assert.equal(
            fingerprint,
            attempt === 'A' && commands[0] === 'A.sendOther' ? 'h0' : 'h1',
            id,
          );
          assert.equal(result, 'result-' + attempt, id);
        }
        const stale = trace.findIndex((s) =>
          s.sender.commits.some((c) => c.approvedToken !== c.failureToken),
        );
        const duplicate = trace.findIndex((s) => s.receiver.commits.length > 1);
        if (stale >= 0) {
          counts.stale++;
          shortestStale = Math.min(shortestStale, stale + 1);
        }
        if (duplicate >= 0) {
          counts.duplicate++;
          shortestDuplicate = Math.min(shortestDuplicate, duplicate + 1);
        }
        for (const outcome of ['recovered', 'conflict', 'manual']) {
          if (trace.some((s) => s.reply.outcome === outcome)) counts[outcome]++;
        }
        if (sender.row.status === 'SENT') counts.sent++;
      }
      assert.equal(shortestStale, policy === 'A' ? 17 : Infinity);
      assert.equal(shortestDuplicate, policy === 'D' ? Infinity : 12);
      assert.deepEqual(
        Object.values(counts),
        {
          A: [1, 12, 0, 0, 0, 28],
          B: [0, 12, 0, 0, 0, 28],
          C: [0, 10, 1, 1, 0, 26],
          D: [0, 0, 6, 5, 2, 20],
        }[policy],
      );
      t.diagnostic(JSON.stringify(counts));
    },
  );
}

test('P01 / one unused F1 approval arrives after a real second failure', () => {
  for (const policy of names) {
    const { trace, sender, receiver } = run('stale-f1', policy);
    const failed = at(trace, 'R.report').sender;
    assert.deepEqual(failed.row, {
      tenantId: 'T',
      eventId: 'E',
      status: 'FAILED',
      retryCount: 3,
      failureToken: 'F2',
    });
    assert.equal(failed.approvals.y.consumed, false);
    assert.equal(failed.approvals.y.failureToken, 'F1');
    assert.equal(receiver.commits.length, 0);
    if (policy === 'A') {
      assert.equal(sender.row.status, 'PENDING');
      assert.equal(sender.row.failureToken, null);
      assert.deepEqual(
        sender.commits.map((c) => [c.approvedToken, c.failureToken]),
        [
          ['F1', 'F1'],
          ['F1', 'F2'],
        ],
      );
    } else {
      assert.equal(at(trace, 'y.apply').reply.outcome, 'stale');
      assert.deepEqual(sender.row, failed.row);
      assert.deepEqual(sender.commits, failed.commits);
    }
  }
});

test('P02 / a competing operator rechecks after commit or rollback', () => {
  for (const policy of names) {
    for (const end of ['commit', 'rollback']) {
      const { trace, sender } = run('race-' + end, policy);
      const prepared = at(trace, 'x.apply').sender;
      assert.equal(prepared.prepared, 'x');
      assert.equal(prepared.row.failureToken, 'F1');
      assert.equal(prepared.row.status, 'FAILED');
      assert.equal(prepared.approvals.x.consumed, false);
      assert.deepEqual(prepared.commits, []);
      const won = end === 'commit';
      const replies = trace
        .filter((s) => s.command === 'y.apply')
        .map((s) => s.reply.outcome);
      assert.deepEqual(replies, ['waiting', won ? 'stale' : 'applied']);
      const resolved = at(trace, 'x.' + end).sender;
      assert.deepEqual(
        resolved.row,
        won
          ? { ...prepared.row, status: 'PENDING', failureToken: null }
          : prepared.row,
      );
      assert.equal(resolved.approvals.x.consumed, won);
      assert.equal(resolved.commits.length, won ? 1 : 0);
      assert.deepEqual(
        sender.commits.map((c) => c.id),
        [won ? 'x' : 'y'],
      );
      assert.equal(sender.row.retryCount, 2);
      assert.equal(sender.row.status, 'SENT');
    }
  }
});

test('P02 / lost sender reply is recovered only with current access', () => {
  for (const policy of names) {
    const { trace, sender } = run('lost-reply', policy);
    const lost = at(trace, 'x.loseReply');
    assert.deepEqual(lost.reply, { outcome: 'unknown' });
    assert.equal(lost.sender.commits.length, 1);
    assert.equal(lost.sender.row.status, 'PENDING');
    assert.equal(lost.sender.approvals.x.consumed, true);
    const replay = at(trace, 'x.apply');
    assert.deepEqual(replay.reply, {
      outcome: 'replayed',
      receipt: sender.commits[0],
    });
    assert.deepEqual(replay.sender, lost.sender);
    const denied = run('lost-revoked', policy);
    assert.deepEqual(denied.trace.at(-1).reply, { outcome: 'denied' });
    assert.deepEqual(denied.sender.commits, lost.sender.commits);
  }
});

test('P03–P05 / each time slot, content and outcome has the expected writers and result', () => {
  for (const policy of names) {
    for (const { id } of timings) {
      const [content, end, position] = id.split('/');
      const { trace, sender, receiver } = run(id, policy);
      const context = policy + ' ' + id;
      const committed = end === 'commit';
      const visible = committed && position === 'before-read';
      const stopped = visible && ['C', 'D'].includes(policy);
      const protectedResult = committed && (stopped || policy === 'D');
      const writers = committed
        ? protectedResult
          ? ['A']
          : ['A', 'R']
        : ['R'];
      assert.deepEqual(
        receiver.commits.map((c) => c.attempt),
        writers,
        context,
      );
      assert.equal(
        at(trace, 'x.read').reply.outcome,
        visible ? 'found' : 'unknown',
        context,
      );
      assert.equal(sender.commits.length, stopped ? 0 : 1, context);
      const mismatch = protectedResult && content === 'changed';
      assert.equal(
        sender.row.status,
        stopped || mismatch ? 'FAILED' : 'SENT',
        context,
      );
      assert.equal(
        sender.row.failureToken,
        stopped ? 'F1' : mismatch ? 'F2' : null,
        context,
      );
      if (protectedResult) {
        const result = at(trace, stopped ? 'x.apply' : 'R.commit').reply;
        assert.deepEqual(
          result,
          mismatch
            ? { outcome: 'conflict' }
            : { outcome: 'recovered', result: first.result },
          context,
        );
        assert.deepEqual(
          receiver.commits,
          [{ ...first, fingerprint: mismatch ? 'h0' : 'h1' }],
          context,
        );
      } else {
        assert.deepEqual(
          at(trace, 'R.commit').reply,
          { outcome: 'committed', result: 'result-R' },
          context,
        );
      }
    }
  }
});

test('P03 / A survives timeout and B aborts only its own wait', () => {
  const prefix = [
    ...failure,
    'x.approve',
    'x.read',
    'x.apply',
    'x.commit',
    'R.send',
    'R.commit',
  ];
  const { trace, sender, receiver } = simulate(prefix, 'D');
  assert.equal(trace[1].sender.row.retryCount, 1);
  assert.equal(trace[1].sender.row.status, 'PENDING');
  assert.equal(trace[2].reply.outcome, 'waiting');
  assert.deepEqual(trace[4].sender.observed, { A: 'unknown', B: 'rolledBack' });
  assert.equal(trace[4].sender.row.failureToken, 'F1');
  assert.equal(trace[4].sender.row.retryCount, 2);
  assert.equal(receiver.owner, 'A');
  assert.deepEqual(receiver.commits, []);
  assert.equal(sender.row.status, 'PROCESSING');
  assert.equal(at(trace, 'R.send').reply.outcome, 'waiting');
  assert.equal(at(trace, 'R.commit').reply.outcome, 'waiting');
  for (const end of ['commit', 'rollback']) {
    const resumed = simulate([...prefix, 'A.' + end, 'R.commit'], 'D');
    assert.deepEqual(resumed.trace.at(-2).sender, sender);
    assert.equal(resumed.receiver.commits.length, 1);
    assert.equal(
      resumed.receiver.commits[0].attempt,
      end === 'commit' ? 'A' : 'R',
    );
  }
});

test('P04 / a lagging read misses an already committed receipt', () => {
  const { trace, receiver } = run('lagging-read');
  const miss = at(trace, 'x.miss');
  assert.deepEqual(miss.receiver.commits, [first]);
  assert.deepEqual(miss.reply, { outcome: 'unknown' });
  assert.deepEqual(at(trace, 'R.commit').reply, {
    outcome: 'recovered',
    result: first.result,
  });
  assert.deepEqual(receiver.commits, [first]);
});

test('P04–P06 / positive evidence resolves the request even without a unique key', () => {
  for (const content of ['same', 'changed']) {
    const id = content + '/commit/before-read';
    const { commands } = paths.find((p) => p.id === id);
    const { trace, sender, receiver } = simulate(commands, 'D', {
      keyAvailable: false,
    });
    assert.deepEqual(
      at(trace, 'x.apply').reply,
      content === 'same'
        ? { outcome: 'recovered', result: first.result }
        : { outcome: 'conflict' },
    );
    assert.deepEqual(sender.commits, []);
    assert.equal(receiver.commits.length, 1);
  }
});

test('P06–P07 / without a durable key, actual rollback and proof of rollback differ', () => {
  for (const policy of ['A', 'B', 'C']) {
    const { trace, receiver } = run('unprotected', policy);
    assert.equal(trace[8].reply.outcome, 'queued');
    assert.deepEqual(
      receiver.commits.map((c) => c.attempt),
      ['A', 'R'],
    );
  }
  for (const id of ['unprotected', 'unobserved-rollback']) {
    const { trace, sender, receiver } = run(id);
    assert.equal(at(trace, 'x.apply').reply.outcome, 'manual');
    assert.deepEqual(sender.observed, { A: 'unknown', B: 'rolledBack' });
    assert.equal(sender.row.failureToken, 'F1');
    assert.equal(sender.approvals.x.consumed, false);
    assert.deepEqual(sender.commits, []);
    assert.equal(receiver.attempts.R, undefined);
    assert.equal(receiver.commits.length, id === 'unprotected' ? 1 : 0);
  }
  const { sender, receiver } = run('proven-rollback');
  assert.equal(receiver.unique, false);
  assert.equal(sender.observed.A, 'rolledBack');
  assert.equal(sender.commits.length, 1);
  assert.equal(sender.row.status, 'SENT');
  assert.deepEqual(
    receiver.commits.map((c) => c.attempt),
    ['R'],
  );
});

test('P07 / replaying x preserves F2, approving z makes progress', () => {
  for (const policy of names) {
    const { trace, receiver, sender } = run('fresh-f2', policy);
    const replay = at(trace, 'x.apply');
    assert.equal(replay.reply.outcome, 'replayed');
    assert.deepEqual(replay.sender, at(trace, 'R.report').sender);
    assert.equal(at(trace, 'z.approve').reply.failureToken, 'F2');
    assert.deepEqual(
      sender.commits.map((c) => [c.id, c.failureToken]),
      [
        ['x', 'F1'],
        ['z', 'F2'],
      ],
    );
    assert.equal(sender.row.status, 'SENT');
    assert.equal(sender.row.retryCount, 3);
    assert.deepEqual(
      receiver.commits.map((c) => c.attempt),
      ['S'],
    );
  }
});

test('execution rechecks approval, grant issuance and edited failure token', () => {
  for (const id of ['revoked', 'reissued']) {
    const { trace, sender } = run(id);
    assert.equal(at(trace, 'x.apply').reply.outcome, 'denied');
    assert.equal(sender.row.failureToken, 'F1');
    assert.deepEqual(sender.commits, []);
  }
  const commands = [
    ...failure,
    'x.approve',
    'x.read',
    'row.edit',
    'x.apply',
    'x.commit',
  ];
  const control = simulate(commands, 'A');
  assert.deepEqual(control.sender.commits, [
    {
      id: 'x',
      tenantId: 'T',
      eventId: 'E',
      approvedToken: 'F1',
      failureToken: 'F2',
    },
  ]);
  for (const policy of ['B', 'C', 'D']) {
    const { sender, trace } = simulate(commands, policy);
    assert.equal(at(trace, 'x.apply').reply.outcome, 'stale');
    assert.equal(sender.row.failureToken, 'F2');
    assert.equal(sender.row.retryCount, 2);
    assert.deepEqual(sender.commits, []);
  }
});
