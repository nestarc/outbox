import { isDelivery } from './commands.mjs';

// O01-1. One event, one business key, maxRetries = 2. The content is
// deliberately outside the key. Each run starts with two independent DBs.
const event = { tenantId: 'T', eventId: 'E' };
const key = { tenantId: 'T', actionId: 'order-1', effectType: 'ship' };
const fingerprint = 'h1';

export const policies = {
  A: { token: false, lookup: false, unique: false },
  B: { token: true, lookup: false, unique: false },
  C: { token: true, lookup: true, unique: false },
  D: { token: true, lookup: true, unique: true },
};

function compare(receipt, requested) {
  return receipt.fingerprint === requested
    ? { outcome: 'recovered', result: receipt.result }
    : { outcome: 'conflict' };
}

// Receiver only. A waiting transaction can abort, but cannot write until
// the owner ends. On resumption it checks the committed binding again.
function receive(db, name, op) {
  const tx = db.attempts[name];
  if (op === 'send' || op === 'sendOther') {
    if (tx) throw new Error('Attempt IDs are single use');
    const state = db.owner ? 'waiting' : 'open';
    db.attempts[name] = {
      state,
      fingerprint: op === 'sendOther' ? 'h0' : fingerprint,
    };
    if (db.unique && !db.owner && !db.commits.length) db.owner = name;
    return { outcome: state };
  }
  if (!tx) return { outcome: 'skipped' }; // No requeue, hence no delivery.
  if (!['open', 'waiting'].includes(tx.state))
    throw new Error('Closed attempt');
  if (op === 'rollback') {
    if (db.owner === name) db.owner = null;
    tx.state = 'rolledBack';
    return { outcome: tx.state };
  }
  if (db.owner && db.owner !== name) return { outcome: 'waiting' };
  if (db.unique && db.commits.length) {
    const reply = compare(db.commits[0], tx.fingerprint);
    tx.state = reply.outcome;
    tx.result = reply.result;
    return reply;
  }
  // Acquire a free key (including after rollback), write the effect and
  // publish its receipt in one commit. No receipt is visible on rollback.
  db.owner = null;
  tx.state = 'committed';
  tx.result = 'result-' + name;
  db.commits.push({
    ...key,
    attempt: name,
    fingerprint: tx.fingerprint,
    result: tx.result,
  });
  return { outcome: tx.state, result: tx.result };
}

// Sender only. Neither a timeout nor an empty read tells us whether A ended.
function report(db, name, outcome) {
  if (db.active !== name) return { outcome: 'skipped' };
  if (['open', 'waiting'].includes(outcome)) throw new Error('No reply yet');
  db.active = null;
  db.observed[name] = outcome;
  const row = db.row;
  if (outcome === 'committed' || outcome === 'recovered') {
    row.status = 'SENT';
  } else {
    row.retryCount++;
    row.status = row.retryCount >= 2 ? 'FAILED' : 'PENDING';
    if (row.status === 'FAILED') row.failureToken = 'F' + ++db.issued;
  }
  return { outcome: row.status, failureToken: row.failureToken };
}

function prepareRetry(db, id, policy) {
  const { row, grant } = db;
  const review = db.approvals[id];
  if (
    !grant ||
    !review ||
    review.tenantId !== row.tenantId ||
    review.eventId !== row.eventId
  ) {
    return { outcome: 'denied' };
  }
  // Check current inspection access before returning an earlier sender
  // receipt. It is not permission to change a later failure.
  if (review.consumed) {
    return {
      outcome: 'replayed',
      receipt: db.commits.find((c) => c.id === id),
    };
  }
  if (review.revoked || review.grant !== grant) return { outcome: 'denied' };
  if (db.prepared) return { outcome: 'waiting' };
  if (
    row.status !== 'FAILED' ||
    (policy.token &&
      (!row.failureToken || review.failureToken !== row.failureToken))
  ) {
    return { outcome: 'stale' };
  }
  if (policy.lookup) {
    const read = db.reads[id];
    if (!read) throw new Error('Missing receiver observation');
    if (read.receipt) return compare(read.receipt, fingerprint);
    const allRolledBack = Object.values(db.observed).every(
      (s) => s === 'rolledBack',
    );
    if (policy.unique && !db.keyAvailable && !allRolledBack) {
      return { outcome: 'manual' };
    }
  }
  db.prepared = id; // The sender row and approval are locked until resolution.
  return { outcome: 'applied' };
}

function resolveRetry(db, id, op) {
  if (db.prepared !== id) return { outcome: 'skipped' };
  db.prepared = null;
  if (op === 'rollback') return { outcome: 'rolledBack' };
  const review = db.approvals[id];
  const receipt = {
    id,
    ...event,
    approvedToken: review.failureToken,
    failureToken: db.row.failureToken,
  };
  review.consumed = true;
  db.commits.push(receipt);
  db.row.status = 'PENDING';
  db.row.failureToken = null;
  return op === 'loseReply'
    ? { outcome: 'unknown' }
    : { outcome: 'queued', receipt };
}

function step(sender, receiver, policy, command, responses) {
  const [name, op, extra] = command.split('.');
  if (extra !== undefined || (op === 'sendOther' && name !== 'A')) {
    throw new Error('Invalid command ' + command);
  }
  if (name === 'worker') {
    if (op === 'kill') return { outcome: 'killed' };
    if (op === 'restart') return { outcome: 'restarted' };
    if (op === 'probe' && ['PROCESSING', 'SENT'].includes(sender.row.status))
      return { outcome: 'idle' };
    if (op === 'expire' && sender.lease === 'live') {
      sender.lease = 'expired';
      return { outcome: 'expired' };
    }
    throw new Error('Invalid worker command ' + command);
  }
  if (isDelivery(name)) {
    switch (op) {
      case 'reclaim':
      case 'claim':
      case 'send':
      case 'sendOther':
        if (op === 'reclaim') {
          if (sender.lease !== 'expired')
            throw new Error('Lease is not expired');
        } else if (sender.row.status !== 'PENDING')
          return { outcome: 'skipped' };
        sender.row.status = 'PROCESSING';
        sender.active = name;
        if ('lease' in sender) sender.lease = 'live';
        sender.observed[name] = 'unknown';
        if (op === 'claim') return { outcome: 'claimed' };
        return receive(receiver, name, op === 'reclaim' ? 'send' : op);
      case 'crashBefore':
      case 'crashAfter':
      case 'loseReply': {
        const actual = receive(
          receiver,
          name,
          op === 'crashBefore' ? 'rollback' : 'commit',
        );
        if (['waiting', 'skipped'].includes(actual.outcome))
          throw new Error('No receiver resolution');
        responses[name] = 'unknown';
        return { outcome: 'unknown' };
      }
      case 'commit':
      case 'rollback': {
        const reply = receive(receiver, name, op);
        responses[name] = reply.outcome;
        return reply;
      }
      case 'timeout':
        return report(sender, name, 'unknown');
      case 'report':
        if (!responses[name]) throw new Error('No reply yet');
        return report(sender, name, responses[name]);
      case 'confirmRollback':
        if (responses[name] !== 'rolledBack')
          throw new Error('No rollback proof');
        sender.observed[name] = 'rolledBack';
        return { outcome: 'confirmed' };
    }
  }
  if (
    sender.prepared &&
    ![
      'apply',
      'commit',
      'loseReply',
      'rollback',
      'crashBefore',
      'crashAfter',
    ].includes(op)
  ) {
    throw new Error('Sender transaction still open');
  }
  if (command === 'grant.revoke') {
    sender.grant = null;
    return { outcome: 'revoked' };
  }
  if (command === 'grant.issue') {
    sender.grant = ++sender.issuedGrants;
    return { outcome: 'issued' };
  }
  if (command === 'row.edit' && sender.row.status === 'FAILED') {
    if (sender.row.failureToken)
      sender.row.failureToken = 'F' + ++sender.issued;
    return { outcome: 'edited' };
  }
  // A new review of a later failure gets its own single-use ID (x2, x3…).
  if (/^[xyz](?:[2-9]|[1-9]\d+)?$/.test(name)) {
    switch (op) {
      case 'approve': {
        const { status, failureToken } = sender.row;
        if (!sender.grant || status !== 'FAILED' || !failureToken)
          return { outcome: 'denied' };
        if (sender.approvals[name])
          throw new Error('Approval IDs are single use');
        sender.approvals[name] = {
          ...event,
          failureToken,
          grant: sender.grant,
          consumed: false,
          revoked: false,
        };
        return { outcome: 'approved', failureToken };
      }
      case 'revoke':
        sender.approvals[name].revoked = true;
        return { outcome: 'revoked' };
      case 'read':
      case 'miss': {
        // A read may lag. Only an explicitly delivered observation crosses DBs.
        const receipt = op === 'read' ? receiver.commits[0] : null;
        const read = receipt
          ? { outcome: 'found', receipt: { ...receipt } }
          : { outcome: 'unknown' };
        sender.reads[name] = read;
        return read;
      }
      case 'apply':
        return prepareRetry(sender, name, policy);
      case 'crashBefore':
      case 'crashAfter':
        if (sender.prepared !== name)
          throw new Error('No prepared transaction');
        resolveRetry(
          sender,
          name,
          op === 'crashBefore' ? 'rollback' : 'commit',
        );
        return { outcome: 'unknown' };
      case 'commit':
      case 'loseReply':
      case 'rollback':
        return resolveRetry(sender, name, op);
    }
  }
  throw new Error('Unknown command ' + command);
}

export function simulate(
  commands,
  policyName,
  { keyAvailable = true, includeLease = false } = {},
) {
  if (!Object.hasOwn(policies, policyName)) throw new Error('Unknown policy');
  const policy = policies[policyName];
  const sender = {
    row: { ...event, status: 'PENDING', retryCount: 0, failureToken: null },
    active: null,
    issued: 0,
    grant: 1,
    issuedGrants: 1,
    keyAvailable,
    prepared: null,
    approvals: {},
    reads: {},
    observed: {},
    commits: [],
  };
  const receiver = {
    unique: policy.unique && keyAvailable,
    owner: null,
    attempts: {},
    commits: [],
  };
  if (includeLease) sender.lease = null;
  // Only messages on this channel can be reported or used as evidence.
  const responses = {};
  const trace = commands.map((command) => {
    const reply = step(sender, receiver, policy, command, responses);
    if (includeLease && sender.row.status !== 'PROCESSING') sender.lease = null;
    return structuredClone({ command, reply, sender, receiver });
  });
  return { trace, sender, receiver };
}

// One input corpus for every policy. An operation whose prerequisite was
// refused (e.g. delivery after a hold) stays in the trace as "skipped".
export function* schedules() {
  const failure = ['A.send', 'A.timeout', 'B.send', 'B.rollback', 'B.report'];
  const review = ['x.approve', 'x.read'];
  const queue = ['x.apply', 'x.commit'];
  const deliver = ['R.send', 'R.commit', 'R.report'];
  const retry = [...review, ...queue, ...deliver];
  const positions = [
    'before-read',
    'after-read',
    'after-apply',
    'after-queue',
    'during-send',
  ];
  for (const content of ['same', 'changed']) {
    const start = [...failure];
    if (content === 'changed') start[0] = 'A.sendOther';
    for (const end of ['commit', 'rollback']) {
      for (const [i, position] of positions.entries()) {
        const steps = retry.toSpliced(i + 1, 0, 'A.' + end);
        yield {
          id: [content, end, position].join('/'),
          commands: [...start, ...steps],
        };
      }
    }
  }

  function path(id, steps, keyAvailable = true) {
    return { id, commands: [...failure, ...steps], keyAvailable };
  }
  yield path('lagging-read', [
    'A.commit',
    'x.approve',
    'x.miss',
    ...queue,
    ...deliver,
  ]);
  yield path(
    'unprotected',
    [...review, ...queue, 'A.commit', ...deliver],
    false,
  );
  yield path('unobserved-rollback', ['A.rollback', ...retry], false);
  yield path(
    'proven-rollback',
    ['A.rollback', 'A.confirmRollback', ...retry],
    false,
  );

  const race = [
    'A.rollback',
    ...review,
    'y.approve',
    'y.read',
    'x.apply',
    'y.apply',
  ];
  for (const end of ['commit', 'rollback']) {
    yield path('race-' + end, [
      ...race,
      'x.' + end,
      'y.apply',
      'y.commit',
      ...deliver,
    ]);
  }
  const lost = ['A.rollback', ...review, 'x.apply', 'x.loseReply'];
  yield path('lost-reply', [...lost, 'x.apply', ...deliver]);
  yield path('lost-revoked', [...lost, 'grant.revoke', 'x.apply']);
  yield path('revoked', ['A.rollback', ...review, 'x.revoke', ...queue]);
  yield path('reissued', [
    'A.rollback',
    ...review,
    'grant.revoke',
    'grant.issue',
    ...queue,
  ]);

  // y is still unconsumed. Replaying x instead would only read its receipt.
  const again = [
    'A.rollback',
    ...review,
    'y.approve',
    ...queue,
    'R.send',
    'R.rollback',
    'R.report',
  ];
  yield path('stale-f1', [...again, 'y.read', 'y.apply', 'y.commit']);
  yield path('fresh-f2', [
    ...again,
    'x.apply',
    'z.approve',
    'z.read',
    'z.apply',
    'z.commit',
    'S.send',
    'S.commit',
    'S.report',
  ]);
}
