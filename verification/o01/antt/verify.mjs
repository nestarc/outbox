import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { evidence } from './evidence.mjs';

const args = process.argv.slice(2);
assert.ok(
  !args.length || (args.length === 2 && args[0] === '--trace'),
  'Usage: node verification/o01/antt/verify.mjs [--trace FILE]',
);
const db = evidence(args[1]);
const claims = [
  'p01_stale',
  'p01_locked',
  'p01_commit',
  'p02_once',
  'p03_saved',
  'p03_once',
  'p04_recover',
  'p05_conflict',
  'confirmed_read',
  'p06_manual',
  'p07_protected',
  'p07_rollback',
  'p07_first',
];
const examples = ['p07_fresh_f2', 'late_while_locked', 'sender_race'];
const kernel = process.platform === 'linux' ? 'both' : 'new';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const read = (name) => readFileSync(join(import.meta.dirname, name), 'utf8');
const source = read('src/Lib.antt');
const project = read('antt-project.json');
assert.deepEqual(JSON.parse(project), { name: 'o01' });

function binary(name) {
  const dirs = process.env.ANTT_BIN_DIR
    ? [process.env.ANTT_BIN_DIR]
    : process.env.PATH.split(delimiter);
  const path = dirs.map((dir) => resolve(dir, name)).find(existsSync);
  assert.ok(path, 'Set ANTT_BIN_DIR to the directory containing ' + name);
  return path;
}
const antt = binary('antt');
const core = binary('antt-core');
const cwd = mkdtempSync(join(tmpdir(), 'o01-3-'));

function run(bin, args, status = 0) {
  const result = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

function check(text, status) {
  writeFileSync(join(cwd, 'src/Lib.antt'), text);
  const { stdout, stderr } = run(antt, ['check', '--no-cache', 'src'], status);
  const log = stdout + stderr;
  const match = log.match(
    /(\d+) declaration\(s\) admitted, (\d+) rejected, (\d+) with holes/,
  );
  assert.ok(match, log);
  const [admitted, rejected, holes] = match.slice(1).map(Number);
  assert.equal(holes, 0, log);
  return { log, counts: { admitted, rejected, holes } };
}

function verify(text, names) {
  const { log, counts } = check(text, 0);
  assert.equal(counts.rejected, 0, log);
  const printed = run(antt, ['print', '--no-cache', 'src/Lib.antt']).stdout;
  writeFileSync(join(cwd, 'proof.core.antt'), printed);
  const selected = names.flatMap((n) => ['--show', 'o01.' + n]);
  const { stdout, stderr } = run(core, [
    '--kernel',
    kernel,
    ...selected,
    'proof.core.antt',
  ]);
  const report = stdout + stderr;
  const items = report.match(/checked: (\d+) items/);
  assert.ok(items, report.slice(0, 500));
  assert.match(report, /native extensions enabled: none/);
  for (const name of names)
    assert.ok(report.includes('"o01.' + name + '"'), name);
  return { ...counts, coreItems: Number(items[1]), coreSHA256: hash(printed) };
}

function appendPaths(text, paths) {
  return text + '\n' + paths.map((p) => p.statement).join('\n');
}

// First require precise type errors on the *unchanged* claims and guarded
// path equalities. Then check the violations against the very same rules.
function removeGuard(flag, violations, failedProofs, dependents) {
  const before = flag + ' = on';
  const after = flag + ' = off';
  assert.equal(source.split(before).length, 2);
  const changed = source.replace(before, after);
  const { log, counts } = check(appendPaths(changed, db.protectedPaths), 1);
  const direct = [...log.matchAll(/TypeMismatch: in `([^`]+)`/g)].map(
    (m) => m[1],
  );
  const affected = violations.map((p) => p.name);
  assert.deepEqual(direct.sort(), [...failedProofs, ...affected].sort(), log);
  const blocked = [
    ...log.matchAll(/DependsOnUnadmitted: (\d+) declaration/g),
  ].reduce((sum, m) => sum + Number(m[1]), 0);
  assert.equal(blocked, dependents, log);
  assert.equal(counts.rejected, direct.length + blocked, log);
  assert.equal(changed.split('-- Proofs').length, 2);
  const [model] = changed.split('-- Proofs');
  assert.ok(model.includes(after));
  const paths = db.protectedPaths.map(
    (p) => violations.find((v) => v.name === p.name) ?? p,
  );
  const witnessed = verify(
    appendPaths(model, paths),
    paths.map((p) => p.name),
  );
  return { ...counts, direct, blocked, violations: affected, witnessed };
}

try {
  mkdirSync(join(cwd, 'src'));
  writeFileSync(join(cwd, 'antt-project.json'), project);
  const paths = db.protectedPaths.map((p) => p.name);
  assert.deepEqual(paths, [
    'db_stale',
    'db_after_read',
    'db_after_queue',
    'db_during_send',
  ]);
  const result = {
    kernel,
    anttSHA256: hash(readFileSync(antt)),
    checkerSHA256: hash(readFileSync(core)),
    sourceSHA256: hash(source),
    traceSHA256: db.digest,
    traceInput: args.length ? 'O01-2 JSONL' : 'O01-1 with pinned O01-2 digest',
    claims,
    examples,
    paths,
    protected: verify(appendPaths(source, db.protectedPaths), [
      ...claims,
      ...examples,
      ...paths,
    ]),
    withoutToken: removeGuard(
      'tokenCheck',
      db.noToken,
      ['p01_stale', 'valid_sender'],
      4,
    ),
    withoutKey: removeGuard(
      'keyGate',
      db.noKey,
      ['p03_saved', 'read_saved', 'late_while_locked'],
      3,
    ),
  };
  console.log(JSON.stringify(result, null, 2));
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
