import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { hash, source, tools, withProject } from '../antt/tools.mjs';
import { identify } from './coverage.mjs';
import { decode } from './decode.mjs';

const extension = readFileSync(new URL('Paths.antt', import.meta.url), 'utf8');

// Use exactly the O01-3 transition definitions. Weak policies are not
// supposed to satisfy the guarded theorems, which are checked separately.
function program(tokenCheck, keyGate) {
  const parts = source.split('-- Proofs');
  assert.equal(parts.length, 2);
  let body = parts[0];
  for (const [name, value] of Object.entries({ tokenCheck, keyGate })) {
    const line = name + ' = on';
    assert.equal(body.split(line).length, 2);
    if (!value) body = body.replace(line, name + ' = off');
  }
  return body + extension;
}

function canonical(_, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, value[k]]),
  );
}

export function jsonl(rows) {
  return rows.map((row) => JSON.stringify(row, canonical) + '\n').join('');
}

export function generate() {
  const checks = [];
  const inputs = [];
  const expected = [];
  withProject(({ verify, normalize }) => {
    function expand(tokenCheck, keyGate, names) {
      const terms = ['step', 'drive', 'execute', ...names];
      const checked = verify(program(tokenCheck, keyGate), terms);
      checks.push({ tokenCheck, keyGate, terms, ...checked });
      return Object.fromEntries(
        names.map((name) => [name, decode(normalize(name))]),
      );
    }
    const neither = expand(false, false, ['blind', 'basic']);
    const token = expand(true, false, [
      'blind',
      'basic',
      'checked',
      'lookupOnly',
      'cautious',
    ]);
    const both = expand(true, true, ['checked']);

    function add(policy, available, unavailable) {
      const paths = [
        ...available.map((p) => ({ ...p, keyAvailable: true })),
        ...unavailable.map((p) => ({ ...p, keyAvailable: false })),
      ];
      const ids = identify(paths);
      if (inputs.length)
        assert.deepEqual(
          ids,
          inputs.slice(0, ids.length).map((p) => p.id),
        );
      for (const [i, { commands, keyAvailable, steps }] of paths.entries()) {
        const id = ids[i];
        inputs.push({ policy, id, keyAvailable, commands });
        expected.push({ policy, id, keyAvailable, steps });
      }
    }
    add('A', neither.blind, neither.basic);
    add('B', token.blind, token.basic);
    add('C', token.checked, token.lookupOnly);
    add('D', both.checked, token.cautious);
  });
  const summary = {
    ...tools,
    pathsSHA256: hash(extension),
    checks,
    runs: inputs.length,
    steps: inputs.reduce((n, p) => n + p.commands.length, 0),
    inputSHA256: hash(jsonl(inputs)),
    expectedSHA256: hash(jsonl(expected)),
  };
  return { inputs, expected, summary };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const mode = process.argv[2];
  assert.ok(
    process.argv.length <= 3 &&
      [undefined, '--inputs', '--expected'].includes(mode),
    'Usage: node verification/o01/paths/generate.mjs [--inputs|--expected]',
  );
  const { inputs, expected, summary } = generate();
  if (!mode) console.log(JSON.stringify(summary, null, 2));
  else process.stdout.write(jsonl(mode === '--inputs' ? inputs : expected));
}
