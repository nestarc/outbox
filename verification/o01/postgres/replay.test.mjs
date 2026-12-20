import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { schedules, simulate } from '../model.mjs';
import { connect } from './fixture.mjs';
import { createReceiver } from './receiver.mjs';
import { createSender } from './sender.mjs';

// Pass only commands and configuration to the two DBs. Neither runner
// imports the model. A timeout does not end a receiver transaction.
async function replay(sender, receiver, commands, policy, keyAvailable = true) {
  await Promise.all([
    sender.reset(policy, keyAvailable),
    receiver.reset(policy === 'D' && keyAvailable),
  ]);
  const results = {};
  async function perform(command) {
    const [name, op] = command.split('.');
    if (['A', 'B', 'R', 'S'].includes(name)) {
      switch (op) {
        case 'send':
        case 'sendOther': {
          const event = await sender.dispatch(name);
          if (!event) return { outcome: 'skipped' };
          return receiver.send(
            name,
            op === 'sendOther' ? 'h0' : event.fingerprint,
          );
        }
        case 'timeout':
          return sender.report(name, 'unknown');
        case 'rollback':
        case 'commit':
          results[name] = await receiver.finish(name, op);
          return results[name];
        case 'report':
          if (results[name].outcome === 'skipped')
            return { outcome: 'skipped' };
          return sender.report(name, results[name].outcome);
        case 'confirmRollback':
          return sender.control(name, op, results[name]);
      }
    }
    const read = ['read', 'miss'].includes(op)
      ? await receiver.read(op === 'miss')
      : undefined;
    return sender.control(name, op, read);
  }
  const trace = [];
  for (const command of commands) {
    try {
      const reply = await perform(command);
      const [s, r] = await Promise.all([
        sender.snapshot(),
        receiver.snapshot(),
      ]);
      trace.push({ command, reply, sender: s, receiver: r });
    } catch (error) {
      throw new Error(`step ${trace.length + 1} ${command}: ${error.message}`, {
        cause: error,
      });
    }
  }
  return trace;
}

function canonical(key, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

test('O01-2 / two PostgreSQL servers agree with the 32 x 4 reference histories', async (t) => {
  const [source, target] = await Promise.all([
    connect(t, 'sender', ['observer', 'worker', 'x', 'y', 'z']),
    connect(t, 'receiver', ['observer', 'reader', 'A', 'B', 'R', 'S']),
  ]);
  assert.notEqual(source.cluster, target.cluster);
  const { observer, reader, A, B, R, S } = target;
  const [sender, receiver] = await Promise.all([
    createSender(source),
    createReceiver({ observer, reader, workers: { A, B, R, S } }),
  ]);
  const paths = [...schedules()];
  assert.equal(paths.length, 32);
  assert.equal(new Set(paths.map((path) => path.id)).size, 32);
  const records = [];
  try {
    for (const policy of ['A', 'B', 'C', 'D']) {
      const counts = {
        steps: 0,
        stale: 0,
        duplicate: 0,
        recovered: 0,
        conflict: 0,
        manual: 0,
        sent: 0,
        senderWaits: 0,
        receiverWaits: 0,
      };
      for (const { id, commands, keyAvailable } of paths) {
        const label = policy + '/' + id;
        const trace = await replay(
          sender,
          receiver,
          commands,
          policy,
          keyAvailable,
        ).catch((error) => {
          throw new Error(label + ' ' + error.message, { cause: error });
        });
        const expected = simulate(commands, policy, { keyAvailable }).trace;
        assert.equal(trace.length, expected.length, label);
        for (const [index, step] of trace.entries()) {
          const context = `${label} step ${index + 1} ${step.command}`;
          assert.deepEqual(step, expected[index], context);
          counts.steps++;
          if (step.reply.outcome === 'waiting') {
            if (step.command.endsWith('.apply')) counts.senderWaits++;
            else counts.receiverWaits++;
          }
        }
        const last = trace.at(-1);
        if (last.sender.commits.some((c) => c.failureToken !== c.approvedToken))
          counts.stale++;
        if (last.receiver.commits.length > 1) counts.duplicate++;
        for (const outcome of ['recovered', 'conflict', 'manual']) {
          if (trace.some((s) => s.reply.outcome === outcome)) counts[outcome]++;
        }
        if (last.sender.row.status === 'SENT') counts.sent++;
        records.push(JSON.stringify({ policy, id, trace }, canonical) + '\n');
      }
      t.diagnostic(policy + ' ' + JSON.stringify(counts));
      assert.equal(counts.steps, 437);
      assert.equal(counts.senderWaits, 2);
      assert.equal(counts.receiverWaits, policy === 'D' ? 33 : 0);
    }
    const evidence = records.join('');
    t.diagnostic(
      'SHA-256 ' + createHash('sha256').update(evidence).digest('hex'),
    );
    if (process.env.O01_TRACE_FILE) {
      await writeFile(process.env.O01_TRACE_FILE, evidence, { flag: 'wx' });
    }
  } finally {
    await receiver.close();
  }
});
