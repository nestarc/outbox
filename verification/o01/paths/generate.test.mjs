import assert from 'node:assert/strict';
import { test } from 'node:test';
import { simulate } from '../model.mjs';
import { compare, observe } from './compare.mjs';
import { identify } from './coverage.mjs';
import { generate } from './generate.mjs';

test('O01-4 / AnTT and the JS model agree on every step of the four policies', () => {
  const { inputs, expected, summary } = generate();
  assert.equal(summary.runs, 216);
  assert.equal(summary.steps, 3332);
  for (const [i, input] of inputs.entries()) {
    const { commands, policy, keyAvailable } = input;
    const { trace } = simulate(commands, policy, { keyAvailable });
    compare(input, trace.map(observe), expected[i].steps, 'JS vs AnTT');
  }
  const paths = inputs.slice(0, 54);
  assert.throws(() => identify(paths.slice(1)), /Missing paths/);
  assert.throws(() => identify(paths.with(1, paths[0])), /Duplicate/);
  assert.throws(
    () => identify(paths.with(0, { ...paths[0], keyAvailable: false })),
    /unexpected/,
  );

  // A mismatch in a transient response must fail even when both final
  // states match. The diagnostic identifies the earliest changed step.
  const i = inputs.findIndex(
    (p) => p.policy === 'D' && p.id === 'same/commit/during-send',
  );
  const { steps } = expected[i];
  const changed = structuredClone(steps);
  changed[9].reply.outcome = 'open';
  changed[11].reply.result = 'result-R';
  assert.throws(
    () => compare(inputs[i], changed, steps, 'probe'),
    /D\/same\/commit\/during-send probe step 10 R.send/,
  );
});
