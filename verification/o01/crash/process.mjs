import assert from 'node:assert/strict';
import { fork } from 'node:child_process';

async function bounded(promise, operation) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('Worker timeout: ' + operation)),
      30000,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// A dispatch reply means the publisher is waiting, not that its poll ended.
// There is only one IPC request in flight, even across dispatch/report.
async function launch(calls) {
  const child = fork(new URL('child.mjs', import.meta.url), [], {
    execArgv: [],
    serialization: 'advanced',
  });
  const base = { ...calls };
  const closed = Promise.withResolvers();
  let pending, failure;
  function fail(error) {
    failure ??= error;
    pending?.reject(failure);
  }
  child.on('error', fail);
  child.on('message', (message) => pending?.resolve(message));
  child.once('exit', (code, signal) => {
    fail(new Error('Worker exited: ' + (signal ?? code)));
    closed.resolve({ code, signal });
  });

  async function call(method, ...args) {
    if (failure) throw failure;
    assert.equal(pending, undefined);
    pending = Promise.withResolvers();
    try {
      child.send({ method, args });
      const reply = await bounded(pending.promise, method);
      if (reply.error) throw reply.error;
      for (const key of ['emitted', 'published', 'reported']) {
        calls[key] = base[key] + reply.calls[key];
      }
      return reply.result;
    } catch (error) {
      failure = error;
      child.kill('SIGKILL');
      throw error;
    } finally {
      pending = undefined;
    }
  }

  async function stop(crash) {
    try {
      if (crash) assert.ok(child.kill('SIGKILL'));
      else if (!failure) {
        await call('close');
        child.disconnect();
      }
      const { code, signal } = await bounded(closed.promise, 'exit');
      if (crash) assert.equal(signal, 'SIGKILL');
      else if (!child.killed) assert.equal(code, 0);
    } finally {
      if (!failure) child.kill('SIGKILL');
    }
  }

  const backend = await call('open');
  return { call, stop, backend, pid: child.pid };
}

export async function createProcessWorker(observer) {
  const calls = {
    emitted: 0,
    published: 0,
    reported: 0,
    killed: 0,
    abandoned: 0,
    restarted: 0,
    probes: 0,
    expired: 0,
  };
  let worker = await launch(calls);
  let eventId, frozen;
  let active = null;
  let fresh = false;

  async function present() {
    const result = await observer.query(
      `SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND datname=current_database()
       AND application_name=$2`,
      [worker.backend, 'o01_sender_crash_' + worker.pid],
    );
    return result.rowCount === 1;
  }

  async function state() {
    const { rows } = await observer.query(
      `SELECT status, claim_token, lease_expires_at::text AS lease,
         (SELECT name FROM deliveries WHERE claim=claim_token AND outcome='unknown') AS name
       FROM outbox_events WHERE id=$1 AND
         (status='SENT' OR (status='PROCESSING' AND lease_expires_at > now()))`,
      [eventId],
    );
    assert.equal(rows.length, 1);
    return rows[0];
  }

  return {
    calls,
    async seed() {
      fresh = false;
      frozen = undefined;
      eventId = await worker.call('seed');
      return eventId;
    },
    async dispatch(name, id) {
      assert.equal(id, eventId);
      fresh = false;
      const result = await worker.call('dispatch', name, id);
      if (frozen?.status === 'PROCESSING') {
        assert.ok(result, 'Recovery did not reclaim the expired row');
        const replacement = await state();
        assert.equal(replacement.name, name);
        assert.notEqual(replacement.claim_token, frozen.claim_token);
        frozen = undefined;
      }
      if (result) active = name;
      return result;
    },
    async report(name, outcome, id) {
      const result = await worker.call('report', name, outcome, id);
      active = null;
      return result;
    },
    async kill() {
      assert.ok(await present());
      frozen = await state();
      assert.equal(frozen.status, active ? 'PROCESSING' : 'SENT');
      assert.equal(frozen.name, active);
      await worker.stop(true);
      const deadline = performance.now() + 5000;
      while (await present()) {
        assert.ok(performance.now() < deadline, 'Worker backend still present');
      }
      worker = null;
      active = null;
      assert.deepEqual(await state(), frozen);
      calls.killed++;
      if (frozen.status === 'PROCESSING') calls.abandoned++;
    },
    async restart() {
      assert.equal(worker, null);
      worker = await launch(calls);
      assert.ok(await present());
      assert.deepEqual(await state(), frozen);
      fresh = true;
      calls.restarted++;
    },
    async probe(id) {
      assert.equal(id, eventId);
      assert.ok(fresh);
      assert.deepEqual(await state(), frozen);
      const count = await worker.call('probe', id, frozen.status);
      assert.equal(count, frozen.status === 'PROCESSING' ? 19 : 10);
      assert.deepEqual(await state(), frozen);
      fresh = false;
      calls.probes += count;
    },
    async expire(id) {
      assert.equal(id, eventId);
      assert.equal(frozen.status, 'PROCESSING');
      const result = await observer.query(
        `UPDATE outbox_events SET lease_expires_at=now()-interval '1 second'
         WHERE id=$1 AND status='PROCESSING' AND claim_token=$2
           AND lease_expires_at=$3::timestamptz AND lease_expires_at > now()`,
        [id, frozen.claim_token, frozen.lease],
      );
      assert.equal(result.rowCount, 1);
      calls.expired++;
    },
    async close() {
      await worker?.stop(false);
      worker = null;
    },
  };
}
