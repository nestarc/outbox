import assert from 'node:assert/strict';
export function config(role) {
  assert.ok(['sender', 'receiver'].includes(role));
  const port = Number(process.env['O01_' + role.toUpperCase() + '_PORT']);
  const password = process.env.POSTGRES_PASSWORD;
  assert.ok(port && password, 'Use verification/o01/postgres/run.sh');
  return {
    host: '127.0.0.1',
    port,
    password,
    user: 'o01',
    database: 'o01_' + role,
    connectionTimeoutMillis: 5000,
  };
}
