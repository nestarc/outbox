/**
 * npm run bench / npm run bench:smoke
 * Never reuse a caller's database. The orchestrator owns the container and
 * cleans up even when the benchmark application or an assertion fails.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { settings } from './guard';

const root = resolve(__dirname, '..');
function docker(...args: string[]) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    timeout: 120000,
  }).trim();
}

// Install the unpacked tarball in a separate consumer with the locked peers.
// Node's package self-reference would otherwise bypass the tarball.
function stage(temp: string) {
  const output = execFileSync(
    'npm',
    ['pack', '--ignore-scripts', '--json', '--pack-destination', temp],
    { cwd: root, encoding: 'utf8' },
  );
  const [pkg] = JSON.parse(output);
  const target = join(temp, 'node_modules/@nestarc/outbox');
  mkdirSync(target, { recursive: true });
  execFileSync('tar', [
    '-xzf',
    join(temp, pkg.filename),
    '-C',
    target,
    '--strip-components=1',
  ]);
  mkdirSync(join(temp, 'bench'));
  for (const file of readdirSync(__dirname).filter((name) =>
    name.endsWith('.ts'),
  )) {
    copyFileSync(join(__dirname, file), join(temp, 'bench', file));
  }
  cpSync(join(root, 'tests/e2e/generated'), join(temp, 'tests/e2e/generated'), {
    recursive: true,
  });
  return pkg.integrity as string;
}

async function main(args: string[]) {
  const config = settings(args);
  if (args.includes('--output'))
    assert(!existsSync(config.output), 'Choose a new JSON output file');
  const temp = mkdtempSync(join(tmpdir(), 'outbox-bench-'));
  const token = randomBytes(12).toString('hex');
  const db = 'outbox_bench_' + token;
  const container = 'outbox-bench-' + token;
  let id: string | undefined;
  try {
    const integrity = stage(temp);
    id = docker(
      'run',
      '--rm',
      '-d',
      '--name',
      container,
      '-p',
      '127.0.0.1::5432',
      '-e',
      'POSTGRES_USER=bench',
      '-e',
      'POSTGRES_PASSWORD=' + token,
      '-e',
      'POSTGRES_DB=' + db,
      'postgres:16-alpine',
    );
    const match = /^127\.0\.0\.1:(\d+)$/.exec(docker('port', id, '5432/tcp'));
    assert(match, 'Expected a single loopback-only port');
    for (let attempt = 0; ; attempt++) {
      try {
        docker(
          'exec',
          id,
          'pg_isready',
          '-h',
          '127.0.0.1',
          '-U',
          'bench',
          '-d',
          db,
        );
        break;
      } catch (error) {
        if (attempt >= 59) throw error;
        await sleep(500);
      }
    }

    const child = spawn(
      process.execPath,
      [
        '-r',
        'ts-node/register/transpile-only',
        join(temp, 'bench/run.ts'),
        ...args,
      ],
      {
        stdio: 'inherit',
        timeout: config.smoke ? 120000 : config.runs * 600000,
        env: {
          ...process.env,
          NODE_PATH: join(root, 'node_modules'),
          TS_NODE_PROJECT: join(root, 'bench/tsconfig.json'),
          DATABASE_URL: '',
          BENCH_TOKEN: token,
          BENCH_PORT: match[1],
          BENCH_INTEGRITY: integrity,
          BENCH_IMAGE: docker('inspect', '--format', '{{.Image}}', id),
        },
      },
    );
    const interrupt = () => child.kill('SIGTERM');
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    const [status, signal] = await once(child, 'exit');
    assert.equal(status, 0, 'Benchmark failed: ' + (signal ?? status));
  } finally {
    try {
      if (id) docker('stop', id);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
