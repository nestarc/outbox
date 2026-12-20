import assert from 'node:assert/strict';
import { createSender } from '../postgres/sender.mjs';
import { createWorker } from '../paths/worker.mjs';
import { connect } from '../postgres/fixture.mjs';
import { createInbox } from '../consumer/receiver.mjs';
import { config } from '../consumer/database.mjs';

async function replay(
  source,
  sender,
  receiver,
  { commands, policy, first, protection, id },
) {
  const mode = policy === 'D' ? protection : 'none';
  await Promise.all([
    sender.reset(policy, mode === 'full'),
    receiver.reset(mode),
  ]);
  const {
    rows: [event],
  } = await source.observer.query('SELECT id FROM outbox_events');
  let response;
  async function perform(cmd) {
    switch (cmd) {
      case 'A.open': {
        const publication = await sender.dispatch('A');
        assert.equal(publication.fingerprint, 'h1');
        // Explicit transport mutation on the first delivery for h0 cases.
        return receiver.open(
          event.id,
          first === 'h0' ? 'h0' : publication.fingerprint,
        );
      }
      case 'A.timeout':
        return (await sender.report('A', 'unknown')).outcome;
      case 'A.commit':
        return receiver.finish();
      case 'B.fail':
        assert.ok(await sender.dispatch('B'));
        return (await sender.report('B', 'rolledBack')).outcome;
      case 'approve':
        return (await sender.control('x', 'approve')).outcome;
      case 'read': {
        const read = await sender.control('x', 'read', await receiver.read());
        return read.receipt ?? read.outcome;
      }
      case 'apply': {
        const decision = await sender.control('x', 'apply');
        return decision.result ?? decision.outcome;
      }
      case 'queue':
        return (await sender.control('x', 'commit')).outcome;
      case 'R.send': {
        const publication = await sender.dispatch('R');
        if (!publication) return 'skipped';
        response = await receiver.receive(event.id, publication.fingerprint);
        return response;
      }
      case 'R.report': {
        if (!response) return 'skipped';
        const result =
          response === 'duplicate'
            ? 'recovered'
            : response === 'manual'
              ? 'unknown'
              : response;
        return (await sender.report('R', result)).outcome;
      }
      default:
        return receiver.clean(cmd);
    }
  }
  const trace = [];
  for (const command of commands) {
    try {
      const reply = await perform(command);
      const [s, r] = await Promise.all([
        sender.snapshot(),
        receiver.snapshot(),
      ]);
      trace.push({
        command,
        reply,
        sender: {
          status: s.row.status,
          retries: s.row.retryCount,
          token: s.row.failureToken,
          queued: s.commits.length,
          consumed: s.approvals.x?.consumed ?? false,
        },
        receiver: r,
      });
    } catch (error) {
      throw new Error(
        id +
          ' step ' +
          (trace.length + 1) +
          ' ' +
          command +
          ' ' +
          error.message,
        { cause: error },
      );
    }
  }
  return { id, trace };
}

export async function execute(t, inputs) {
  const [source, target] = await Promise.all([
    connect(t, 'sender', ['observer', 'worker', 'x']),
    connect(t, 'receiver', ['observer']),
  ]);
  assert.notEqual(source.cluster, target.cluster);
  const driver = createWorker(source.worker);
  const sender = await createSender(source, driver);
  const receiver = await createInbox(target.observer, config('receiver'));
  const observed = [];
  try {
    for (const input of inputs)
      observed.push(await replay(source, sender, receiver, input));
  } finally {
    await Promise.all([receiver.close(), driver.close()]);
  }
  assert.equal(driver.calls.emitted, inputs.length);
  assert.equal(driver.calls.published, driver.calls.reported);
  t.diagnostic(JSON.stringify(driver.calls));
  return observed;
}
