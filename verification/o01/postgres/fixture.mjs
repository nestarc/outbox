import assert from 'node:assert/strict';
import { Client } from 'pg';
import { isDelivery } from '../commands.mjs';

const sessions = new WeakMap();
const schema = process.env.O01_SCHEMA ?? 'public';
assert.ok(['public', 'o01_paths', 'o01_rounds', 'o01_crash'].includes(schema));

export function createClient(role, name) {
  const database = 'o01_' + role;
  const port = Number(process.env['O01_' + role.toUpperCase() + '_PORT']);
  const password = process.env.POSTGRES_PASSWORD;
  assert.ok(port && password, 'Run sh verification/o01/postgres/run.sh');
  return new Client({
    host: '127.0.0.1',
    port,
    database,
    user: 'o01',
    password,
    application_name: database + '_' + name,
    connectionTimeoutMillis: 5000,
    options: '-c statement_timeout=20000 -c search_path=' + schema,
  });
}

export async function connect(t, role, names) {
  const database = 'o01_' + role;
  const clients = {};
  t.after(() => Promise.all(Object.values(clients).map((c) => c.end())));
  await Promise.all(
    names.map(async (name) => {
      const client = createClient(role, name);
      clients[name] = client;
      await client.connect();
    }),
  );
  const pids = Object.values(clients).map((c) => c.processID);
  assert.equal(new Set(pids).size, names.length);
  // Each stage installs its own migrations in the same two disposable DBs.
  if (schema !== 'public')
    await clients.observer.query('CREATE SCHEMA ' + schema);
  const {
    rows: [server],
  } = await clients.observer.query(
    `SELECT system_identifier::text AS cluster, current_database() AS db,
            current_schema() AS namespace,
            current_setting('server_version') AS version FROM pg_control_system()`,
  );
  assert.equal(server.db, database);
  assert.equal(server.namespace, schema);
  sessions.set(clients.observer, { role, clients });
  t.diagnostic(
    `${database}.${schema} PostgreSQL ${server.version}, cluster ${server.cluster}, ${pids.length} sessions`,
  );
  return { ...clients, cluster: server.cluster };
}

// Only a fixture-owned operator or delivery session may be terminated.
// The observer and the worker process use separate connections.
export async function crashSession(observer, name, client) {
  const { role, clients } = sessions.get(observer);
  assert.equal(clients[name], client);
  assert.ok(
    (role === 'sender' && /^[xyz](?:[1-9]\d*)?$/.test(name)) ||
      (role === 'receiver' && isDelivery(name)),
    'Unexpected crash target ' + name,
  );
  const db = 'o01_' + role;
  const pid = client.processID;
  const errors = [];
  // pg can emit both the administrator shutdown and the socket closure.
  client.on('error', (error) => errors.push(error));
  const ended = new Promise((resolve) => client.once('end', resolve));
  const { rows } = await observer.query(
    `SELECT pg_terminate_backend(pid, 5000) AS terminated
       FROM pg_stat_activity
      WHERE pid=$1 AND pid<>pg_backend_pid() AND backend_type='client backend'
        AND datname=current_database() AND datname=$2 AND application_name=$3
        AND usename=current_user`,
    [pid, db, db + '_' + name],
  );
  assert.deepEqual(rows, [{ terminated: true }], 'Backend not terminated');
  await ended;
  assert.equal(errors[0]?.code, '57P01', errors[0]?.message);
  const remaining = await observer.query(
    'SELECT 1 FROM pg_stat_activity WHERE pid=$1',
    [pid],
  );
  assert.equal(remaining.rowCount, 0, 'Terminated backend is still present');

  // Replace the entry used by t.after as well as the caller's local handle.
  const replacement = createClient(role, name);
  clients[name] = replacement;
  await replacement.connect();
  assert.notEqual(replacement.processID, pid);
  return replacement;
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
