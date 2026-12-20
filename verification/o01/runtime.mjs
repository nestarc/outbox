import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

// The packed runner copies the harness into an isolated consumer without
// TypeScript sources. Never fall back to a local build or a different package.
const require = createRequire(import.meta.url);
const packed = process.env.O01_PACKED === '1';
if (!packed) require('ts-node/register/transpile-only');
export const {
  OutboxTenantAdminService,
  OutboxEmitter,
  OutboxEvent,
  OutboxPoller,
} = require(packed ? '@nestarc/outbox' : '../../src/index.ts');

export function migration(name) {
  const file = 'src/sql/' + name + '.sql';
  return readFile(
    packed
      ? require.resolve('@nestarc/outbox/' + file)
      : new URL('../../' + file, import.meta.url),
    'utf8',
  );
}
