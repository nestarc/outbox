import assert from 'node:assert/strict';
import { Client } from 'pg';

export async function connect(t, role, names) {
  const database = 'o01_' + role;
  const port = Number(process.env['O01_' + role.toUpperCase() + '_PORT']);
  const password = process.env.POSTGRES_PASSWORD;
  assert.ok(port && password, 'Run sh verification/o01/postgres/run.sh');
  const clients = {};
  t.after(() => Promise.all(Object.values(clients).map((c) => c.end())));
  await Promise.all(
    names.map(async (name) => {
      const client = new Client({
        host: '127.0.0.1',
        port,
        database,
        user: 'o01',
        password,
        application_name: database + '_' + name,
        connectionTimeoutMillis: 5000,
        options: '-c statement_timeout=20000 -c search_path=public',
      });
      clients[name] = client;
      await client.connect();
    }),
  );
  const pids = Object.values(clients).map((c) => c.processID);
  assert.equal(new Set(pids).size, names.length);
  const {
    rows: [server],
  } = await clients.observer.query(
    `SELECT system_identifier::text AS cluster, current_database() AS db,
            current_setting('server_version') AS version FROM pg_control_system()`,
  );
  assert.equal(server.db, database);
  t.diagnostic(
    `${database} PostgreSQL ${server.version}, cluster ${server.cluster}, ${pids.length} sessions`,
  );
  return { ...clients, cluster: server.cluster };
}

// Attach an error handler before leaving a statement outstanding. In
// particular, cancelling a blocked INSERT produces a real SQL error.
export function trackQuery(promise) {
  return promise.then(
    (result) => ({ result }),
    (error) => ({ error }),
  );
}

export async function waitForBlock(observer, blocked, blocker, tracked) {
  let finished = false;
  tracked.then(() => {
    finished = true;
  });
  const deadline = performance.now() + 5000;
  while (!finished) {
    // A third updater may wait on the first waiter's tuple lock.
    // UNION visits each PID only once even if the wait graph cycles.
    const {
      rows: [row],
    } = await observer.query(
      `WITH RECURSIVE blockers(pid) AS (
         SELECT unnest(pg_blocking_pids($2::int))
         UNION
         SELECT unnest(pg_blocking_pids(pid)) FROM blockers
       )
       SELECT EXISTS (SELECT 1 FROM blockers WHERE pid = $1::int) AS blocked`,
      [blocker.processID, blocked.processID],
    );
    if (row.blocked) return true;
    if (performance.now() > deadline) {
      throw new Error(
        `No observed lock path ${blocked.processID} -> ${blocker.processID}`,
      );
    }
  }
  return false;
}
