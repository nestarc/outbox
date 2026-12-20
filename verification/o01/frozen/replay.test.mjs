import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { hash, jsonl } from '../jsonl.mjs';
import { simulate } from '../model.mjs';
import { compare, observe } from '../paths/compare.mjs';
import { decode, load, validate, verifyManifest } from './load.mjs';

for (const [stage, runs, steps] of [
  ['paths', 216, 3332],
  ['rounds', 176, 6856],
  ['crash', 212, 3364],
]) {
  test(stage + ' / replay all frozen steps and full host state in JS', () => {
    const corpus = load(stage);
    const { inputs, expected, summary, previous } = corpus;
    assert.equal(summary.runs, runs);
    assert.equal(summary.steps, steps);
    const raw = inputs.map((input, i) => {
      const { policy, id, commands } = input;
      const { trace } = simulate(commands, policy, input);
      compare(input, trace.map(observe), expected[i].steps, 'JS vs JSONL');
      return { policy, id, trace };
    });
    assert.equal(hash(jsonl(raw)), previous.fullTraceSHA256);
  });
}

test('the manifest must match all six historical digests exactly once', () => {
  const pins = readFileSync(new URL('SHA256SUMS', import.meta.url), 'utf8');
  const first = pins.slice(0, pins.indexOf('\n') + 1);
  assert.throws(() => verifyManifest(pins + first), /SHA256SUMS/);
  assert.throws(() => verifyManifest(pins.slice(first.length)), /SHA256SUMS/);
  assert.throws(() => verifyManifest(pins.replace(/^./, '?')), /SHA256SUMS/);
});

test('both pins reject changed bytes before parsing', () => {
  const { inputs, expected, summary } = load('paths');
  for (const [rows, pin] of [
    [inputs, summary.inputSHA256],
    [expected, summary.expectedSHA256],
  ]) {
    const bytes = Buffer.from(jsonl(rows));
    bytes[0] = 0;
    assert.throws(() => decode(bytes, pin, 'probe'), /probe SHA-256/);
  }
});

test('missing, duplicate and mispaired paths cannot pass coverage', () => {
  const { inputs, expected, summary } = load('crash');
  const check = (rows, answers) => validate('crash', rows, answers, summary);
  assert.throws(() => check(inputs.slice(1), expected.slice(1)));
  assert.throws(() => check(inputs.with(0, inputs[1]), expected), /Duplicate/);
  assert.throws(
    () => check(inputs, expected.with(0, expected[53])),
    /crash\/A/,
  );
  const changed = { ...inputs[53], keyAvailable: !inputs[53].keyAvailable };
  assert.throws(() => check(inputs.with(53, changed), expected), /crash\/B/);
  const wrong = structuredClone(expected[0]);
  wrong.steps[0].command = 'A.rollback';
  assert.throws(() => check(inputs, expected.with(0, wrong)), /crash\/A/);
});

test('a transient mismatch reports policy, path and first divergent step', () => {
  const { inputs, expected } = load('paths');
  const i = inputs.findIndex(
    (p) => p.policy === 'D' && p.id === 'same/commit/during-send',
  );
  const steps = expected[i].steps;
  const changed = structuredClone(steps);
  changed[9].reply.outcome = 'open';
  changed[11].reply.result = 'result-R';
  assert.throws(
    () => compare(inputs[i], changed, steps, 'probe'),
    /D\/same\/commit\/during-send probe step 10 R.send/,
  );
});
