import assert from 'node:assert/strict';

// Read only the constructor applications and two nested lists emitted by
// "antt nf --whole". No evaluation, substitution or policy logic here.
function parse(text, { tag, arity, read }) {
  const tokens = text.match(/\[\]|[a-zA-Z]+|\S/gu);
  let i = 0;
  function take(want) {
    assert.equal(tokens[i++], want, 'Unexpected normal form at token ' + i);
  }
  function term() {
    if (tokens[i] !== '(') {
      const word = tokens[i++];
      assert.match(word, /^[a-zA-Z]+$/);
      return word;
    }
    take('(');
    const args = [];
    while (tokens[i] !== ')') args.push(term());
    take(')');
    return args;
  }
  function list(item) {
    const xs = [];
    while (tokens[i] !== '[]') {
      xs.push(item());
      take('∷');
    }
    take('[]');
    return xs;
  }
  const paths = list(() => {
    take('(');
    const steps = list(() => {
      take(tag);
      return read(...Array.from({ length: arity }, term));
    });
    take(')');
    return steps;
  });
  assert.equal(i, tokens.length);
  return paths;
}

export function lookup(map, k) {
  assert.ok(Object.hasOwn(map, k), 'Unknown constructor ' + k);
  return map[k];
}

function nat(n) {
  if (n === 'z') return 0;
  assert.equal(n[0], 's');
  return 1 + nat(n[1]);
}

const actors = { alice: 'x', bob: 'y', carol: 'z' };
function reviewId(actor) {
  let round = 1;
  while (Array.isArray(actor)) {
    assert.equal(actor.length, 2);
    assert.equal(actor[0], 'nextReview');
    actor = actor[1];
    round++;
  }
  const name = lookup(actors, actor);
  return round === 1 ? name : name + round;
}

const phases = {
  ready: 'PENDING',
  busy: 'PROCESSING',
  dead: 'FAILED',
  done: 'SENT',
};
const actions = {
  startA: 'A.send',
  otherA: 'A.sendOther',
  timeoutA: 'A.timeout',
  startB: 'B.send',
  backB: 'B.rollback',
  reportB: 'B.report',
  endA: 'A.commit',
  backA: 'A.rollback',
  proofA: 'A.confirmRollback',
  startR: 'R.send',
  endR: 'R.commit',
  backR: 'R.rollback',
  reportR: 'R.report',
  startS: 'S.send',
  endS: 'S.commit',
  reportS: 'S.report',
  revokeGrant: 'grant.revoke',
  issueGrant: 'grant.issue',
};
const reviews = {
  approve: 'approve',
  read: 'read',
  miss: 'miss',
  prepare: 'apply',
  commit: 'commit',
  lose: 'loseReply',
  abortTx: 'rollback',
  revoke: 'revoke',
};
const retries = {
  retryStart: 'send',
  retryBack: 'rollback',
  retryReport: 'report',
};

export function commandOf(op) {
  if (typeof op === 'string') return lookup(actions, op);
  if (Object.hasOwn(retries, op[0])) {
    const round = nat(op[1]);
    assert.ok(round > 0, 'Retry numbers start at one');
    return 'R' + round + '.' + retries[op[0]];
  }
  return reviewId(op[1]) + '.' + lookup(reviews, op[0]);
}

const event = { tenantId: 'T', eventId: 'E' };
const attempt = (n) => lookup({ 1: 'A', 2: 'R', 3: 'S' }, nat(n));
const result = (n) => 'result-' + attempt(n);
const token = (n) => 'F' + nat(n);

function effect(f, r) {
  return {
    tenantId: 'T',
    actionId: 'order-1',
    effectType: 'ship',
    attempt: attempt(r),
    fingerprint: 'h' + nat(f),
    result: result(r),
  };
}

function book(b) {
  if (b === 'empty') return null;
  assert.equal(b[0], 'saved');
  return effect(b[1], b[2]);
}

function effects(e) {
  if (e === 'noEffects') return [];
  const [tag, f, r, tail] = e;
  assert.equal(tag, 'effect');
  return [...effects(tail), effect(f, r)];
}

function receipts(q) {
  if (q === 'noneQueued') return [];
  const [tag, actor, approved, actual, tail] = q;
  assert.equal(tag, 'receipt');
  return [
    ...receipts(tail),
    {
      id: reviewId(actor),
      ...event,
      approvedToken: token(approved),
      failureToken: token(actual),
    },
  ];
}

export function replyOf(w, op, commits) {
  if (typeof w === 'string') {
    const outcome = lookup(
      {
        opened: 'open',
        skipped: 'skipped',
        revoked: 'revoked',
        granted: 'issued',
        pendingAgain: 'PENDING',
        sent: 'SENT',
        proved: 'confirmed',
      },
      w,
    );
    return w === 'pendingAgain' || w === 'sent'
      ? { outcome, failureToken: null }
      : { outcome };
  }
  const [tag, value] = w;
  if (tag === 'approved')
    return { outcome: 'approved', failureToken: token(value) };
  if (tag === 'lost') {
    assert.equal(commits.at(-1).failureToken, token(value));
    return { outcome: 'unknown' };
  }
  if (tag === 'observed') {
    const receipt = book(value);
    return receipt ? { outcome: 'found', receipt } : { outcome: 'unknown' };
  }
  assert.equal(tag, 'out');
  if (value === 'replayed') {
    const id = reviewId(op[1]);
    const receipt = commits.find((c) => c.id === id);
    assert.ok(receipt, 'Missing original receipt');
    return { outcome: 'replayed', receipt };
  }
  if (typeof value === 'string') {
    assert.ok(
      [
        'applied',
        'denied',
        'stale',
        'waiting',
        'manual',
        'rolledBack',
        'conflict',
      ].includes(value),
      value,
    );
    return { outcome: value };
  }
  const [name, n] = value;
  if (name === 'issued') return { outcome: 'FAILED', failureToken: token(n) };
  if (name === 'queued') {
    const receipt = commits.at(-1);
    assert.equal(receipt.failureToken, token(n));
    return { outcome: 'queued', receipt };
  }
  return {
    outcome: lookup({ wrote: 'committed', recovered: 'recovered' }, name),
    result: result(n),
  };
}

export function fields(row, phase, count, grant, actor, first, queued, log) {
  const [kind, generation, approved] = row;
  assert.ok(['pending', 'failed', 'held'].includes(kind));
  const commits = receipts(queued);
  return {
    row: {
      ...event,
      status: lookup(phases, phase),
      retryCount: nat(count),
      failureToken: kind === 'pending' ? null : token(generation),
    },
    issued: nat(generation),
    grant: nat(grant) || null,
    prepared: actor === 'nobody' ? null : reviewId(actor),
    approvedToken: kind === 'held' ? token(approved) : null,
    commits,
    first: book(first),
    effects: effects(log),
  };
}

function sample(op, wire, ...args) {
  const state = fields(...args);
  return {
    command: commandOf(op),
    reply: replyOf(wire, op, state.commits),
    ...state,
  };
}

export function decode(
  text,
  format = { tag: 'sample', arity: 10, read: sample },
) {
  return parse(text, format).map((steps) => ({
    commands: steps.map((s) => s.command),
    steps,
  }));
}
