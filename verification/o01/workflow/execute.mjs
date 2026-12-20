import assert from 'node:assert/strict';
import { OutboxTenantAdminService } from '../runtime.mjs';
import { Pool } from 'pg';
import { createWorker } from '../paths/worker.mjs';
import { createSender } from '../postgres/sender.mjs';
import { connect } from '../postgres/fixture.mjs';
import { config } from '../consumer/database.mjs';
import { createInbox } from '../consumer/receiver.mjs';
import { approvals, install } from '../consumer/approvals.mjs';

async function replay(
  { sender, receiver, pool },
  { id, commands, first, protectedKey, singleDelivery },
) {
  await Promise.all([
    sender.reset('D', protectedKey),
    receiver.reset(protectedKey ? 'full' : 'none'),
  ]);
  const {
    rows: [event],
  } = await pool.query('SELECT id FROM outbox_events');
  const admin = new OutboxTenantAdminService({ prisma: {} }).forTenant('T');
  const host = await approvals(pool, admin, receiver, event.id, {
    protectedKey,
    singleDelivery,
  });
  async function perform(command) {
    const [name, op] = command.split('.');
    if (['x', 'y', 'z'].includes(name)) {
      return op === 'approve' ? host.approve(name) : host.request(name, op);
    }
    switch (command) {
      case 'grant.revoke':
      case 'grant.issue':
        return (await sender.control(name, op)).outcome;
      case 'A.open': {
        const publication = await sender.dispatch('A');
        assert.equal(publication.fingerprint, 'h1');
        return receiver.open(
          event.id,
          first === 'h0' ? 'h0' : publication.fingerprint,
        );
      }
      case 'A.timeout':
        return (await sender.report('A', 'unknown')).outcome;
      case 'A.commit':
        return receiver.finish();
      case 'inbox.delete':
        return receiver.clean('delete');
      case 'inbox.purge':
        return receiver.clean('purge');
      case 'cache.expire': {
        const { rowCount } = await pool.query(
          "UPDATE idempotency_records SET expires_at=clock_timestamp()-interval '1 second' WHERE expires_at>clock_timestamp()",
        );
        assert.equal(rowCount, 1);
        return 'expired';
      }
    }
    if (op === 'fail') {
      assert.ok(await sender.dispatch(name));
      return (await sender.report(name, 'rolledBack')).outcome;
    }
    if (op === 'deliver') {
      const { fingerprint } = await sender.dispatch(name);
      const result = await receiver.receive(event.id, fingerprint);
      await sender.report(name, result === 'duplicate' ? 'recovered' : result);
      return result;
    }
    throw Error(command);
  }
  const trace = [];
  for (const command of commands) {
    try {
      const reply = await perform(command);
      const [s, r, hostState] = await Promise.all([
        sender.snapshot(),
        receiver.snapshot(),
        host.snapshot(),
      ]);
      trace.push({
        command,
        reply,
        sender: {
          status: s.row.status,
          token: s.row.failureToken,
          retries: s.row.retryCount,
          grant: s.grant,
          ...hostState,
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
    connect(t, 'sender', ['observer', 'worker']),
    connect(t, 'receiver', ['observer']),
  ]);
  assert.notEqual(source.cluster, target.cluster);
  const pool = new Pool(config('sender'));
  const driver = createWorker(source.worker);
  let receiver;
  try {
    const sender = await createSender(source, driver);
    await install(pool);
    receiver = await createInbox(target.observer, config('receiver'));
    const observed = [];
    for (const input of inputs)
      observed.push(await replay({ sender, receiver, pool }, input));
    assert.equal(driver.calls.emitted, inputs.length);
    assert.equal(driver.calls.published, driver.calls.reported);
    t.diagnostic(JSON.stringify(driver.calls));
    return observed;
  } finally {
    await Promise.all([driver.close(), receiver?.close(), pool.end()]);
  }
}
