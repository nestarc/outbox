import { corpus } from '../pinned.mjs';

// A timed out with its handler still inside the receiver transaction.
// B fails before reaching the receiver. The automatic path never needs B.
export function schedules() {
  const inputs = [];
  for (const policy of ['A', 'B', 'C', 'D']) {
    for (const first of ['h1', 'h0']) {
      for (const timing of [
        'auto',
        'beforeRead',
        'afterRead',
        'afterQueue',
        'inFlight',
      ]) {
        for (const cleanup of [
          'purge',
          'delete',
          'boundary',
          'before',
          'purgeBoundary',
        ]) {
          if (!['purge', 'delete'].includes(cleanup) && timing !== 'auto')
            continue;
          for (const protection of cleanup === 'delete'
            ? ['full', 'key', 'none']
            : ['full']) {
            const commands = ['A.open', 'A.timeout'];
            const finish = ['A.commit', cleanup];
            if (timing === 'auto') commands.push(...finish);
            else {
              commands.push('B.fail', 'approve');
              if (timing === 'beforeRead') commands.push(...finish);
              commands.push('read');
              if (timing === 'afterRead') commands.push(...finish);
              commands.push('apply', 'queue');
              if (timing === 'afterQueue') commands.push(...finish);
              if (timing === 'inFlight') commands.push(cleanup, 'A.commit');
            }
            commands.push('R.send', 'R.report');
            inputs.push({
              id: [policy, first, timing, cleanup, protection].join('/'),
              policy,
              first,
              protection,
              commands,
            });
          }
        }
      }
    }
  }
  return inputs;
}

export function predict({ policy, first, protection, commands }) {
  const sender = {
    status: 'PENDING',
    retries: 0,
    token: null,
    queued: 0,
    consumed: false,
  };
  const receiver = { inbox: null, purged: false, key: null, effects: [] };
  const original = { fingerprint: first, result: 'result-A' };
  const mode = policy === 'D' ? protection : 'none';
  let found = false,
    prepared = false,
    response;
  const match = first === 'h1';
  function step(cmd) {
    switch (cmd) {
      case 'A.open':
        sender.status = 'PROCESSING';
        receiver.inbox = 'PROCESSING';
        return 'processing';
      case 'A.timeout':
        sender.retries++;
        return (sender.status = 'PENDING');
      case 'B.fail':
        sender.retries++;
        sender.token = 'F1';
        return (sender.status = 'FAILED');
      case 'approve':
        return 'approved';
      case 'A.commit':
        receiver.inbox = 'COMPLETED';
        receiver.effects.push(original);
        if (mode !== 'none') receiver.key = mode === 'key' ? 'key' : original;
        return 'committed';
      case 'purgeBoundary':
      case 'before':
      case 'boundary':
        return 0;
      case 'purge':
        if (receiver.inbox !== 'COMPLETED') return 0;
        receiver.purged = true;
        return 1;
      case 'delete':
        if (receiver.inbox !== 'COMPLETED') return 0;
        receiver.inbox = null;
        return 1;
      case 'read':
        found =
          receiver.inbox === 'COMPLETED' || (mode === 'full' && !!receiver.key);
        return found ? { fingerprint: first, result: 'result-A' } : 'unknown';
      case 'apply':
        if (['C', 'D'].includes(policy) && found)
          return match ? 'result-A' : 'conflict';
        if (policy === 'D' && mode !== 'full') return 'manual';
        prepared = true;
        return 'applied';
      case 'queue':
        if (!prepared) return 'skipped';
        sender.queued++;
        sender.consumed = true;
        sender.token = null;
        sender.status = 'PENDING';
        return 'queued';
      case 'R.send':
        if (sender.status !== 'PENDING') return 'skipped';
        sender.status = 'PROCESSING';
        if (receiver.inbox) response = match ? 'duplicate' : 'conflict';
        else if (receiver.key) {
          response =
            mode === 'key' ? 'manual' : match ? 'recovered' : 'conflict';
          receiver.inbox = response === 'recovered' ? 'COMPLETED' : 'DEAD';
        } else {
          response = 'committed';
          receiver.inbox = 'COMPLETED';
          receiver.effects.push({ fingerprint: 'h1', result: 'result-R' });
        }
        return response;
      case 'R.report':
        if (!response) return 'skipped';
        if (['manual', 'conflict'].includes(response)) {
          sender.token = ++sender.retries === 2 ? 'F1' : 'F2';
          return (sender.status = 'FAILED');
        }
        return (sender.status = 'SENT');
      default:
        throw Error(cmd);
    }
  }
  return commands.map((command) =>
    structuredClone({ command, reply: step(command), sender, receiver }),
  );
}
export const load = (create = false) =>
  corpus(import.meta.url, schedules(), predict, create);
