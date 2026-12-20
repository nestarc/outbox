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

const kernel = process.platform === 'linux' ? 'both' : 'new';
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const read = (name) => readFileSync(join(import.meta.dirname, name), 'utf8');
export const source = read('src/Lib.antt');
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
export const tools = {
  kernel,
  anttSHA256: hash(readFileSync(antt)),
  checkerSHA256: hash(readFileSync(core)),
  sourceSHA256: hash(source),
};

// Each run works on private copies, including the weakened guard variants.
export function withProject(fn) {
  const cwd = mkdtempSync(join(tmpdir(), 'o01-'));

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
    const { stdout, stderr } = run(
      antt,
      ['check', '--no-cache', 'src'],
      status,
    );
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
    return {
      ...counts,
      coreItems: Number(items[1]),
      coreSHA256: hash(printed),
    };
  }

  function normalize(name) {
    return run(antt, ['nf', '--whole', '--no-cache', 'src/Lib.antt', name])
      .stdout;
  }

  try {
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'antt-project.json'), project);
    return fn({ check, verify, normalize });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
