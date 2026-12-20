// Run from a built checkout. The temporary app has no access to a src/
// fallback. Each study gets its own pair of disposable PostgreSQL servers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const require = createRequire(import.meta.url);
const {
  packArtifact,
  verifyArtifact,
} = require('../../../scripts/release-artifact.js');
const root = resolve(import.meta.dirname, '../../..');
const fixture = join(root, 'verification/o01');
const work = mkdtempSync(join(realpathSync(tmpdir()), 'o01-packed-'));
const pkg = join(work, 'package.tgz');
const env = { ...process.env, O01_PACKED: '1' };
delete env.NODE_PATH;
const run = (command, args, extra = {}) =>
  execFileSync(command, args, { cwd: work, env, stdio: 'inherit', ...extra });
const json = (f) => JSON.parse(readFileSync(f, 'utf8'));
const copy = (file, dest = file) =>
  cpSync(join(fixture, file), join(work, dest), { recursive: true });

try {
  const info = packArtifact(work);
  assert.equal(info.name, '@nestarc/outbox');
  const verify = () => verifyArtifact(pkg, join(work, 'metadata.json'));
  verify();
  const target = 'verification/o01/';
  const studies = ['retention', 'workflow', 'progress'];
  for (const file of [
    ...studies,
    'commands.mjs',
    'runtime.mjs',
    'jsonl.mjs',
    'pinned.mjs',
    'postgres/run.sh',
    'postgres/sender.mjs',
    'postgres/fixture.mjs',
    'paths/worker.mjs',
    'consumer/receiver.mjs',
    'consumer/approvals.mjs',
    'consumer/client.mjs',
    'consumer/database.mjs',
    'consumer/transport.mjs',
  ]) {
    copy(file, target + file);
  }
  copy('consumer/schema.prisma', 'schema.prisma');
  const manifest = json(join(fixture, 'consumer/package.json'));
  const lock = json(join(fixture, 'consumer/package-lock.json'));
  const spec = 'file:package.tgz';
  manifest.dependencies[info.name] = spec;
  lock.packages[''].dependencies[info.name] = spec;
  const { peerDependencies, peerDependenciesMeta, engines } = json(
    join(root, 'package.json'),
  );
  const path = 'node_modules/' + info.name;
  assert.equal(lock.packages[path], undefined);
  lock.packages[path] = {
    version: info.version,
    resolved: spec,
    integrity: info.integrity,
    peerDependencies,
    peerDependenciesMeta,
    engines,
  };
  for (const [name, data] of [
    ['package.json', manifest],
    ['package-lock.json', lock],
  ])
    writeFileSync(join(work, name), JSON.stringify(data));
  run('npm', [
    'ci',
    '--strict-peer-deps',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--prefer-offline',
  ]);
  run('npm', ['run', 'generate']);
  run('npm', ['ls', '--all'], { stdio: 'pipe' });
  assert.ok(!existsSync(join(work, 'src')));
  const consumer = createRequire(join(work, 'package.json'));
  assert.equal(consumer.resolve(info.name), join(work, path, 'dist/index.js'));
  assert.equal(
    json(join(work, 'node_modules/.package-lock.json')).packages[path]
      .integrity,
    info.integrity,
  );
  assert.ok(!info.files.some((file) => file.startsWith('verification/')));
  for (const stage of studies) {
    const output = join(work, stage + '.jsonl');
    run('sh', [target + 'postgres/run.sh', '--' + stage], {
      env: { ...env, O01_TRACE_FILE: output },
    });
    assert.ok(
      readFileSync(output).equals(
        readFileSync(join(fixture, stage, 'expected.jsonl')),
      ),
      stage,
    );
  }
  verify();
  const dry = JSON.parse(
    run(
      'npm',
      [
        'publish',
        pkg,
        '--dry-run',
        '--ignore-scripts',
        '--offline',
        '--registry=http://127.0.0.1:1/',
        '--access',
        'public',
        '--json',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
    ),
  );
  assert.equal(dry[info.name].integrity, info.integrity);
  console.log('O01-10 verified archive SHA-256', info.sha256);
} finally {
  rmSync(work, { recursive: true, force: true });
}
