import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { identify as crash } from '../crash/coverage.mjs';
import { hash, jsonl } from '../jsonl.mjs';
import { identify as paths } from '../paths/coverage.mjs';
import { identify as rounds } from '../rounds/coverage.mjs';

const stages = { paths, rounds, crash };
const policies = ['A', 'B', 'C', 'D'];
const read = (file) => readFileSync(new URL(file, import.meta.url));
const history = Object.fromEntries(
  Object.keys(stages).map((stage) => [
    stage,
    JSON.parse(read('../' + stage + '/results.json')),
  ]),
);

export function verifyManifest(text) {
  const pins = Object.entries(history).map(
    ([stage, record]) =>
      `${record.inputSHA256}  ${stage}/inputs.jsonl\n` +
      `${record.expectedSHA256}  ${stage}/expected.jsonl\n`,
  );
  assert.equal(text, pins.join(''), 'SHA256SUMS vs historical results');
}

// The original results pin the exact bytes, including row order and final LF.
// Never fall back to regenerating a missing or damaged fixture.
export function decode(bytes, digest, file) {
  assert.equal(hash(bytes), digest, file + ' SHA-256');
  const text = bytes.toString('utf8');
  assert.ok(text.endsWith('\n'), file + ' missing final LF');
  const rows = text
    .slice(0, -1)
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(jsonl(rows), text, file + ' canonical JSONL');
  return rows;
}

export function validate(stage, inputs, expected, summary) {
  const { runs, steps } = summary;
  assert.equal(runs % policies.length, 0);
  assert.equal(inputs.length, runs);
  assert.equal(expected.length, runs);
  const first = inputs.slice(0, runs / policies.length);
  assert.deepEqual(
    stages[stage](first),
    first.map((path) => path.id),
    stage + ' path IDs',
  );
  for (const [i, input] of inputs.entries()) {
    const { policy, id, keyAvailable, commands } = input;
    const label = stage + '/' + policy + '/' + id;
    const original = first[i % first.length];
    assert.deepEqual(
      input,
      {
        policy: policies[Math.floor(i / first.length)],
        id: original.id,
        keyAvailable: original.keyAvailable,
        commands: original.commands,
        ...(stage === 'crash' ? { includeLease: true } : {}),
      },
      label,
    );
    assert.equal(typeof keyAvailable, 'boolean', label);
    if (stage === 'rounds') assert.equal(keyAvailable, true, label);
    const { steps: observations, ...identity } = expected[i];
    assert.deepEqual(identity, { policy, id, keyAvailable }, label);
    assert.deepEqual(
      observations.map((s) => s.command),
      commands,
      label,
    );
  }
  assert.equal(
    inputs.reduce((n, p) => n + p.commands.length, 0),
    steps,
  );
}

export function load(stage) {
  assert.ok(Object.hasOwn(stages, stage));
  verifyManifest(read('SHA256SUMS').toString('utf8'));
  const previous = history[stage];
  const { runs, steps, inputSHA256, expectedSHA256 } = previous;
  const summary = { runs, steps, inputSHA256, expectedSHA256 };
  function rows(name, digest) {
    const file = stage + '/' + name + '.jsonl';
    return decode(read(file), digest, file);
  }
  const inputs = rows('inputs', inputSHA256);
  const expected = rows('expected', expectedSHA256);
  validate(stage, inputs, expected, summary);
  return { inputs, expected, summary, previous };
}
