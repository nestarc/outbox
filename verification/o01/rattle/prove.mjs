import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { hash, source, tools } from '../antt/tools.mjs';
import { lower } from './reference.mjs';
import { bind, checkABI, functions } from './mir.mjs';

const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const rt = read('src/lib.rt');
const specs = read('specs/Lib.antt');
const fragment = (name) => read('refinement/' + name + '.antt');
const contracts = fragment('Contracts');
const step = fragment('Step');

function save(name, data) {
  if (process.env.O01_PROOF_DIR)
    writeFileSync(join(process.env.O01_PROOF_DIR, name), data, { flag: 'wx' });
}

const claims = [
  'authority_contract',
  'sender_contract',
  'receiver_contract',
  'tenant_denied',
  'event_denied',
  'access_denied',
  'grant_changed',
  'revoked_denied',
  'read_only',
  'missing_stale',
  'stale_rejected',
  'unknown_hold',
  'stage_hidden',
  'commit_atomic',
  'abort_atomic',
  'lost_replay',
  'receiver_rollback',
  'sender_refines',
  'receiver_refines',
  'step_refines',
  'initial_refines',
  'history_refines',
  'replies_refine',
  'mir_p02_once',
  'mir_p03_once',
  'fresh_progress',
];

function project(cwd) {
  const root = resolve(process.env.RATTLE_ROOT);
  const mounts = {
    std: join(root, 'antt/lib'),
    native: join(root, 'antt/lib/native'),
  };
  for (const key of ['Language', 'Ieee', 'Integers']) {
    mounts['Rattle' + key] = join(root, 'logic/semantics', key.toLowerCase());
  }
  mkdirSync(join(cwd, 'src'));
  writeFileSync(
    join(cwd, 'antt-project.json'),
    JSON.stringify({
      name: 'o01',
      mounts,
      'native-extensions': ['nat', 'char', 'string'],
    }),
  );
  const file = 'src/Lib.antt';
  const limit = ['--step-limit', '1500000000'];
  function run(name, args, status = 0) {
    const binary = process.env.ANTT_BIN_DIR
      ? resolve(process.env.ANTT_BIN_DIR, name)
      : name;
    const res = spawnSync(binary, args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    if (res.error) throw res.error;
    assert.equal(res.status, status, (res.stderr + res.stdout).slice(0, 3500));
    return name === 'antt-core' || args[0] === 'check'
      ? res.stdout + res.stderr
      : res.stdout;
  }

  function check(text, reject = false) {
    writeFileSync(join(cwd, file), text);
    const log = run(
      'antt',
      ['check', '--no-cache', ...limit, file],
      reject ? 1 : 0,
    );
    const m = log.match(
      /(\d+) declaration\(s\) admitted, (\d+) rejected, (\d+) with holes/,
    );
    assert.ok(m, log.slice(0, 500));
    const [admitted, rejected, holes] = m.slice(1).map(Number);
    assert.equal(holes, 0);
    assert.equal(rejected, reject ? 1 : 0, log.slice(0, 900));
    if (reject) {
      assert.match(log, /TypeMismatch: in `sender_contract`/);
      save('rejection.log', log);
    }
    return { admitted, rejected, holes };
  }

  function verify(label, text, terms) {
    const counts = check(text);
    const standalone = run('antt', [
      'print',
      '--standalone',
      '--no-cache',
      ...limit,
      file,
    ]);
    // --standalone prints the transitive closure including Prim. The
    // core checker predeclares Prim, rejecting duplicate definitions.
    const core = standalone
      .split('\n\n')
      .filter((s) => !/^(?:(?:data|record|sealed|symbol) )?"Prim\./.test(s))
      .join('\n\n');
    writeFileSync(join(cwd, 'proof.core.antt'), core);
    const output = run('antt-core', [
      '--kernel',
      tools.kernel,
      '--allow-native-ext',
      'nat,char,string',
      ...limit,
      ...terms.flatMap((name) => ['--show', 'o01.' + name]),
      'proof.core.antt',
    ]);
    const items = output.match(/checked: (\d+) items/);
    assert.ok(items, output.slice(0, 460));
    save(label + '.core.antt', core);
    save(label + '.check.log', output);
    for (const name of terms)
      assert.ok(output.includes('"o01.' + name + '"'), name);
    const nf = run('antt', [
      'nf',
      '--no-cache',
      '--whole',
      '--memory-limit',
      '2GiB',
      ...limit,
      file,
      'tables',
    ]);
    const values = nf.trim().split(' ∷ ');
    save(label + '.table.txt', nf);
    assert.equal(values.pop(), '[]');
    assert.ok(
      values.every((v) => /^([0-9]|1[0-3])$/.test(v)),
      'Invalid MIR return',
    );
    const tables = {};
    for (const [name, [, arity]] of Object.entries(functions)) {
      tables[name] = values.splice(0, 2 ** arity).map(Number);
      assert.equal(tables[name].length, 2 ** arity);
    }
    assert.equal(values.length, 0);
    return {
      tables,
      report: {
        ...counts,
        terms,
        coreItems: Number(items[1]),
        coreSHA256: hash(core),
        tableSHA256: hash(nf),
      },
    };
  }
  return { check, verify };
}

function prefix(mir) {
  const evaluator = fragment('Mir');
  const start = evaluator.indexOf('data Cell');
  assert.ok(start > 0);
  return [
    evaluator.slice(0, start),
    specs,
    evaluator.slice(start),
    source,
    bind(mir),
    fragment('Tables'),
  ].join('\n');
}

export function prove() {
  checkABI(rt);
  const mir = lower(rt);
  save('original.mir.json', JSON.stringify(mir));
  const cwd = mkdtempSync(join(tmpdir(), 'o01-mir-'));
  try {
    const { check, verify } = project(cwd);
    const normal = verify(
      'original',
      [
        prefix(mir),
        contracts,
        step,
        fragment('Atomic'),
        fragment('History'),
      ].join('\n'),
      claims,
    );
    const guard = 'else if token_changed { 7 }';
    assert.equal(rt.split(guard).length, 2);
    const changed = rt.replace(guard, '');
    checkABI(changed);
    const mutant = lower(changed);
    save('withoutToken.mir.json', JSON.stringify(mutant));
    assert.deepEqual(
      mutant.filter((f, i) => f.mir !== mir[i].mir).map((f) => f.name),
      ['sender_step'],
    );
    const weak = prefix(mutant);
    // No weakening of the spec. Require exactly the named type error,
    // then separately check the positive witness over the very same MIR.
    const refused = check(weak + '\n' + contracts, true);
    const parts = step.split('read_refines :');
    assert.equal(parts.length, 2);
    const witness = verify(
      'withoutToken',
      [weak, parts[0], fragment('Counterexample')].join('\n'),
      ['wrong_stage', 'wrong_commit'],
    );
    const differences = Object.keys(functions).map((name) => [
      name,
      normal.tables[name].filter((v, i) => v !== witness.tables[name][i])
        .length,
    ]);
    return {
      normal: normal.tables,
      mutant: witness.tables,
      report: {
        ...tools,
        nativeExtensions: ['nat', 'char', 'string'],
        rattleSHA256: hash(rt),
        specsSHA256: hash(specs),
        mirSHA256: hash(JSON.stringify(mir)),
        checked: normal.report,
        withoutToken: {
          rattleSHA256: hash(changed),
          mirSHA256: hash(JSON.stringify(mutant)),
          refused,
          failedClaim: 'sender_contract',
          differences: Object.fromEntries(differences),
          witness: witness.report,
        },
      },
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
