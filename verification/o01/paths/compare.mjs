import assert from 'node:assert/strict';

// Project *observed* facts only. Failure generations have been renamed by
// the sender at issuance. The book is the first committed business row.
export function observe({ command, reply, sender, receiver }) {
  const { row, issued, grant, prepared, approvals, commits } = sender;
  return {
    command,
    reply,
    row,
    ...('lease' in sender ? { lease: sender.lease } : {}),
    issued,
    grant,
    prepared,
    approvedToken: prepared ? approvals[prepared].failureToken : null,
    commits,
    first: receiver.commits[0] ?? null,
    effects: receiver.commits,
  };
}

export function compare({ policy, id, commands }, actual, expected, source) {
  const label = policy + '/' + id + ' ' + source;
  assert.equal(actual.length, commands.length, label);
  assert.equal(expected.length, commands.length, label);
  for (const [i, command] of commands.entries()) {
    try {
      assert.deepEqual(actual[i], expected[i]);
    } catch (error) {
      const prefix = commands.slice(0, i + 1).join(' ');
      error.message = `${label} step ${i + 1} ${command}\n${prefix}\n${error.message}`;
      throw error;
    }
  }
}

export function counts(runs) {
  const result = {
    runs: runs.length,
    steps: 0,
    staleQueue: 0,
    duplicate: 0,
    recovered: 0,
    conflict: 0,
    manual: 0,
    sent: 0,
    queues: 0,
    effects: 0,
    senderWaits: 0,
    receiverWaits: 0,
  };
  for (const { steps } of runs) {
    result.steps += steps.length;
    const last = steps.at(-1);
    result.queues += last.commits.length;
    result.effects += last.effects.length;
    if (last.commits.some((c) => c.failureToken !== c.approvedToken))
      result.staleQueue++;
    if (last.effects.length > 1) result.duplicate++;
    if (last.row.status === 'SENT') result.sent++;
    for (const outcome of ['recovered', 'conflict', 'manual']) {
      if (steps.some((s) => s.reply.outcome === outcome)) result[outcome]++;
    }
    for (const { command, reply } of steps) {
      if (reply.outcome === 'waiting') {
        if (command.endsWith('.apply')) result.senderWaits++;
        else result.receiverWaits++;
      }
    }
  }
  return result;
}
