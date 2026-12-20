import { corpus } from '../pinned.mjs';

export function schedules() {
  const paths = [];
  function add(id, tail, first = null, protectedKey = true) {
    const prefix = first ? ['A.open', 'A.timeout'] : ['A.fail'];
    paths.push({
      id,
      first,
      protectedKey,
      commands: [...prefix, 'B.fail', 'x.approve', ...tail.split(' ')],
    });
  }
  add('normal', 'x.submit R.deliver');
  add('race', 'x.race R.deliver');
  add('conflicting-key', 'y.approve x.submit y.reuse R.deliver');
  add('replay', 'x.lose x.submit R.deliver');
  add('revoked-replay', 'x.lose grant.revoke x.submit R.deliver');
  add('revoked-execution', 'grant.revoke x.submit');
  add(
    'reissued',
    'grant.revoke grant.issue x.submit y.approve y.submit R.deliver',
  );
  add('rollback', 'x.rollback cache.expire x.submit R.deliver');
  add('expired-lease', 'x.expire x.submit R.deliver');
  add(
    'stale-and-fresh',
    'y.approve x.submit R.fail y.submit x.submit z.approve z.submit S.deliver',
  );
  add('cache-expiry', 'x.submit cache.expire x.submit R.deliver');
  add('unprotected', 'x.submit A.commit', 'h1', false);
  for (const first of ['h1', 'h0']) {
    add('early-' + first, 'A.commit inbox.delete x.submit', first);
    for (const cleanup of ['purge', 'delete']) {
      add(
        'late-' + cleanup + '-' + first,
        'x.lose A.commit inbox.' + cleanup + ' x.submit R.deliver',
        first,
      );
    }
  }
  return paths;
}

export function predict({ commands, first, protectedKey, singleDelivery }) {
  const s = {
    status: 'PENDING',
    token: null,
    retries: 0,
    grant: 1,
    actions: {},
    cached: 0,
    queued: 0,
  };
  const r = { inbox: null, purged: false, key: null, effects: [] };
  const approvals = {},
    cache = new Set();
  let failure = 0,
    issuance = 1;
  function fail() {
    s.retries++;
    if (s.retries < 2) return (s.status = 'PENDING');
    s.token = 'F' + ++failure;
    return (s.status = 'FAILED');
  }
  function effect(fingerprint, result) {
    const change = { fingerprint, result };
    r.inbox = 'COMPLETED';
    r.effects.push(change);
    if (protectedKey) r.key = change;
  }
  function perform(cmd) {
    const [name, op] = cmd.split('.');
    if (op === 'fail' || op === 'timeout') return fail();
    if (op === 'approve') {
      approvals[name] = { token: s.token, grant: s.grant };
      return (s.actions[name] = 'approved');
    }
    if (op === 'deliver') {
      if (r.key && r.key.fingerprint !== 'h1') {
        if (!r.inbox) r.inbox = 'DEAD';
        fail();
        return 'conflict';
      }
      s.status = 'SENT';
      if (r.inbox) return 'duplicate';
      if (r.key) {
        r.inbox = 'COMPLETED';
        return 'recovered';
      }
      effect('h1', 'result-R');
      return 'committed';
    }
    switch (cmd) {
      case 'grant.revoke':
        s.grant = null;
        return 'revoked';
      case 'grant.issue':
        s.grant = ++issuance;
        return 'issued';
      case 'cache.expire':
        cache.clear();
        return 'expired';
      case 'A.open':
        s.status = 'PROCESSING';
        r.inbox = 'PROCESSING';
        return 'processing';
      case 'A.commit':
        effect(first, 'result-A');
        return 'committed';
      case 'inbox.delete':
        r.inbox = null;
        return 1;
      case 'inbox.purge':
        r.purged = true;
        return 1;
    }
    if (op === 'reuse') return 'keyConflict';
    if (!s.grant) return 'FORBIDDEN';
    if (cache.has(name)) return 'replayed/' + s.actions[name];
    if (s.actions[name] === 'approved') {
      const review = approvals[name];
      if (review.grant !== s.grant || review.token !== s.token)
        return 'STALE_PLAN';
      if (op === 'expire') return 'lostLease';
      if (op === 'rollback') return 'rolledBack';
      const evidence = r.key ?? (r.inbox === 'COMPLETED' ? r.effects[0] : null);
      if (evidence)
        s.actions[name] =
          evidence.fingerprint === 'h1' ? 'recovered' : 'conflict';
      else if (!protectedKey && !(singleDelivery && !first && s.retries === 2))
        s.actions[name] = 'manual';
      else {
        s.actions[name] = 'queued';
        s.status = 'PENDING';
        s.token = null;
        s.queued++;
      }
    }
    cache.add(name);
    s.cached = cache.size;
    return op === 'lose' ? 'unknown' : s.actions[name];
  }
  return commands.map((command) =>
    structuredClone({
      command,
      reply: perform(command),
      sender: s,
      receiver: r,
    }),
  );
}
export const load = (create = false) =>
  corpus(import.meta.url, schedules(), predict, create);
