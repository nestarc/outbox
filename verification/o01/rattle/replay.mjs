import assert from 'node:assert/strict';
import { isDelivery } from '../commands.mjs';

const event = { tenantId: 'T', eventId: 'E' };
const key = { tenantId: 'T', actionId: 'order-1', effectType: 'ship' };
const payload = 'h1';

// The host schedules commands, records observations and applies the returned
// tags. Only the receiver sees its open transactions and live business key.
export function replay(
  { policy, commands, keyAvailable = true, includeLease = false },
  call,
) {
  assert.ok(['A', 'B', 'C', 'D'].includes(policy));
  const unique = policy === 'D' && keyAvailable;
  const row = {
    ...event,
    status: 'PENDING',
    retryCount: 0,
    failureToken: null,
  };
  const state = {
    row,
    issued: 0,
    grant: 1,
    prepared: null,
    approvedToken: null,
    commits: [],
    first: null,
    effects: [],
  };
  let grants = 1;
  const reviews = new Map();
  const observed = new Map();
  const attempts = new Map();
  let active = null;
  let owner = null;

  function sender(id, op) {
    const review = reviews.get(id);
    let access;
    if (op === 'apply') {
      access = call(
        'authorize',
        review?.tenantId === row.tenantId,
        review?.eventId === row.eventId,
        state.grant !== null,
        Boolean(review?.receipt),
        review?.grant === state.grant,
        Boolean(review?.revoked),
      );
      assert.ok([5, 6, 10].includes(access));
    }
    const finish = op === 'commit' || op === 'loseReply';
    const aborting = op === 'rollback';
    const locked =
      finish || aborting ? state.prepared === id : state.prepared !== null;
    // A prior read is a snapshot. Never re-read the live key at apply.
    const seen = policy === 'C' || policy === 'D' ? review?.read : null;
    const safe =
      policy !== 'D' ||
      keyAvailable ||
      [...observed.values()].every((value) => value === 'rolledBack');
    const tag = call(
      'sender_step',
      locked,
      finish,
      aborting,
      op === 'fail',
      access === 5,
      access === 6,
      row.status !== 'FAILED',
      !row.failureToken || !review?.failureToken,
      policy !== 'A' && review?.failureToken !== row.failureToken,
      Boolean(seen),
      seen?.fingerprint === payload,
      safe,
    );
    switch (tag) {
      case 0:
        return { outcome: 'skipped' };
      case 1:
        row.status = 'FAILED';
        row.failureToken = 'F' + ++state.issued;
        return { outcome: row.status, failureToken: row.failureToken };
      case 2:
        return { outcome: 'waiting' };
      case 3: {
        const receipt = {
          id,
          ...event,
          approvedToken: state.approvedToken,
          failureToken: row.failureToken,
        };
        state.commits.push(receipt);
        review.receipt = receipt;
        row.status = 'PENDING';
        row.failureToken = null;
        state.prepared = state.approvedToken = null;
        return op === 'loseReply'
          ? { outcome: 'unknown' }
          : { outcome: 'queued', receipt };
      }
      case 4:
        state.prepared = state.approvedToken = null;
        return { outcome: 'rolledBack' };
      case 5:
        return { outcome: 'denied' };
      case 6:
        return { outcome: 'replayed', receipt: review.receipt };
      case 7:
        return { outcome: 'stale' };
      case 8:
        return { outcome: 'recovered', result: seen.result };
      case 9:
        return { outcome: 'conflict' };
      case 10:
        state.prepared = id;
        state.approvedToken = review.failureToken;
        return { outcome: 'applied' };
      case 11:
        return { outcome: 'manual' };
      default:
        throw new Error('Unexpected sender tag ' + tag);
    }
  }

  function receive(id, op, tx) {
    if (op === 'commit' && owner && owner !== id) return { outcome: 'waiting' };
    if (owner === id) owner = null;
    const { fingerprint } = tx;
    const tag = call(
      'receiver_step',
      op === 'rollback',
      state.first !== null,
      unique,
      state.first?.fingerprint === fingerprint,
    );
    switch (tag) {
      case 4:
        return { outcome: 'rolledBack' };
      case 8:
        return { outcome: 'recovered', result: state.first.result };
      case 9:
        return { outcome: 'conflict' };
      case 12:
      case 13: {
        const result = 'result-' + id;
        const effect = { ...key, attempt: id, fingerprint, result };
        state.effects.push(effect);
        if (tag === 12) state.first = effect;
        return { outcome: 'committed', result };
      }
      default:
        throw new Error('Unexpected receiver tag ' + tag);
    }
  }

  function delivery(id, op) {
    if (op === 'send' || op === 'sendOther') {
      if (row.status !== 'PENDING') return { outcome: 'skipped' };
      active = id;
      row.status = 'PROCESSING';
      observed.set(id, 'unknown');
      attempts.set(id, { fingerprint: op === 'sendOther' ? 'h0' : payload });
      if (owner) return { outcome: 'waiting' };
      if (unique && !state.first) owner = id;
      return { outcome: 'open' };
    }
    const tx = attempts.get(id);
    if (!tx) return { outcome: 'skipped' };
    if (op === 'commit' || op === 'rollback') {
      const reply = receive(id, op, tx);
      tx.outcome = reply.outcome;
      return reply;
    }
    if (op === 'confirmRollback') {
      assert.equal(tx.outcome, 'rolledBack');
      observed.set(id, tx.outcome);
      return { outcome: 'confirmed' };
    }
    assert.ok(op === 'timeout' || op === 'report');
    if (active !== id) return { outcome: 'skipped' };
    active = null;
    const value = op === 'timeout' ? 'unknown' : tx.outcome;
    observed.set(id, value);
    if (value === 'committed' || value === 'recovered') row.status = 'SENT';
    else if (++row.retryCount >= 2) return sender(id, 'fail');
    else row.status = 'PENDING';
    return { outcome: row.status, failureToken: row.failureToken };
  }

  function perform(command) {
    const [id, op] = command.split('.');
    // Lease recovery and the transport's response channel belong to the
    // host. Execute the corresponding MIR commit/abort even when hidden.
    if (id === 'worker') {
      if (op === 'kill') return { outcome: 'killed' };
      if (op === 'restart') return { outcome: 'restarted' };
      if (op === 'probe') {
        assert.ok(['SENT', 'PROCESSING'].includes(row.status));
        return { outcome: 'idle' };
      }
      assert.equal(op, 'expire');
      assert.equal(state.lease, 'live');
      state.lease = 'expired';
      return { outcome: 'expired' };
    }
    if (op === 'reclaim') {
      assert.equal(state.lease, 'expired');
      row.status = 'PENDING';
      return delivery(id, 'send');
    }
    if (op === 'claim') {
      assert.equal(row.status, 'PENDING');
      active = id;
      row.status = 'PROCESSING';
      observed.set(id, 'unknown');
      return { outcome: 'claimed' };
    }
    if (
      op === 'crashBefore' ||
      op === 'crashAfter' ||
      (op === 'loseReply' && isDelivery(id))
    ) {
      const resolution = op === 'crashBefore' ? 'rollback' : 'commit';
      const reply = isDelivery(id)
        ? delivery(id, resolution)
        : sender(id, resolution);
      if (reply.outcome === 'skipped') return reply;
      assert.notEqual(reply.outcome, 'waiting');
      if (isDelivery(id)) attempts.get(id).outcome = 'unknown';
      return { outcome: 'unknown' };
    }
    if (isDelivery(id)) return delivery(id, op);
    const review = reviews.get(id);
    switch (op) {
      case 'approve':
        assert.ok(state.grant && row.failureToken && !review);
        reviews.set(id, {
          ...event,
          grant: state.grant,
          failureToken: row.failureToken,
        });
        return { outcome: 'approved', failureToken: row.failureToken };
      case 'read':
      case 'miss':
        review.read = op === 'read' ? state.first : null;
        return review.read
          ? { outcome: 'found', receipt: review.read }
          : { outcome: 'unknown' };
      case 'revoke':
        if (id === 'grant') state.grant = null;
        else review.revoked = true;
        return { outcome: 'revoked' };
      case 'issue':
        state.grant = ++grants;
        return { outcome: 'issued' };
      case 'apply':
      case 'commit':
      case 'loseReply':
      case 'rollback':
        return sender(id, op);
      default:
        throw new Error('Unexpected command ' + command);
    }
  }

  return commands.map((command) => {
    const reply = perform(command);
    if (includeLease && command !== 'worker.expire') {
      state.lease = row.status === 'PROCESSING' ? 'live' : null;
    }
    return structuredClone({ command, reply, ...state });
  });
}
