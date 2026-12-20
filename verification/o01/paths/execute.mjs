import assert from 'node:assert/strict';
import { connect } from '../postgres/fixture.mjs';
import { createReceiver } from '../postgres/receiver.mjs';
import { replay } from '../postgres/replay.mjs';
import { createSender } from '../postgres/sender.mjs';
import { createWorker } from './worker.mjs';

// Keep expectations and model decisions out of the database runner.
export async function execute(
  t,
  inputs,
  {
    operators = ['x', 'y', 'z'],
    attempts = ['A', 'B', 'R', 'S'],
    processWorker,
  } = {},
) {
  const [source, target] = await Promise.all([
    connect(t, 'sender', ['observer', 'worker', ...operators]),
    connect(t, 'receiver', ['observer', 'reader', ...attempts]),
  ]);
  assert.notEqual(source.cluster, target.cluster);
  const { observer, reader } = target;
  const workers = Object.fromEntries(attempts.map((id) => [id, target[id]]));
  const driver = processWorker
    ? await processWorker(source.observer)
    : createWorker(source.worker);
  const raw = [];
  let receiver;
  try {
    const sender = await createSender(source, driver);
    receiver = await createReceiver({ observer, reader, workers });
    for (const { policy, id, keyAvailable, commands } of inputs) {
      try {
        const trace = await replay(
          sender,
          receiver,
          commands,
          policy,
          keyAvailable,
        );
        raw.push({ policy, id, trace });
      } catch (error) {
        throw new Error(policy + '/' + id + ' ' + error.message, {
          cause: error,
        });
      }
    }
  } finally {
    await Promise.all([driver.close(), receiver?.close()]);
  }
  // Fail if the SQL-only O01-2 worker was used, even if its state matches.
  const deliveries = raw.reduce(
    (sum, run) => sum + Object.keys(run.trace.at(-1).sender.observed).length,
    0,
  );
  assert.equal(driver.calls.emitted, inputs.length);
  assert.equal(driver.calls.published, deliveries);
  assert.equal(
    driver.calls.reported + (driver.calls.abandoned ?? 0),
    deliveries,
  );
  return { raw, calls: driver.calls };
}
