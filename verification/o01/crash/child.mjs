import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Logger } from '@nestjs/common';
import { createWorker } from '../paths/worker.mjs';
import { createClient } from '../postgres/fixture.mjs';

Logger.overrideLogger(false);
const require = createRequire(import.meta.url);
const { STUCK_RECOVERY_INTERVAL } = require('../../../src/outbox.constants.ts');
const db = createClient('sender', 'crash_' + process.pid);
const worker = createWorker(db);

const methods = {
  async open() {
    await db.connect();
    return db.processID;
  },
  seed: worker.seed,
  dispatch: worker.dispatch,
  report: worker.report,
  async probe(eventId, status) {
    const before = worker.calls.published;
    // Exercise a full sweep with a live lease. Reserve the second sweep
    // for the poll immediately following explicit expiry.
    const count =
      status === 'PROCESSING'
        ? 2 * STUCK_RECOVERY_INTERVAL - 1
        : STUCK_RECOVERY_INTERVAL;
    for (let i = 0; i < count; i++) {
      assert.equal(await worker.dispatch('probe', eventId), undefined);
    }
    assert.equal(worker.calls.published, before);
    return count;
  },
  async close() {
    await worker.close();
    await db.end();
  },
};

// Do not keep the client or a blocked publisher alive if the parent exits.
process.once('disconnect', () => process.exit());
process.on('message', async ({ method, args }) => {
  try {
    assert.ok(Object.hasOwn(methods, method));
    const result = await methods[method](...args);
    process.send({ result, calls: worker.calls });
  } catch (error) {
    process.send({ error });
  }
});
