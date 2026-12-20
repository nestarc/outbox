import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { generate } from '../paths/generate.mjs';
import { compareRuns, mutation, runtime } from './compare.mjs';
import { checkABI } from './mir.mjs';
import { prove } from './prove.mjs';

test('Rattle contracts must bind every parameter, without a rejection precondition', () => {
  const source = readFileSync(new URL('src/lib.rt', import.meta.url), 'utf8');
  checkABI(source);
  assert.throws(() =>
    checkABI(
      source.replace('ensures {', 'requires { tenant ≡ true } ensures {'),
    ),
  );
  assert.throws(() =>
    checkABI(
      source.replace(
        'specs.permission tenant event',
        'specs.permission event tenant',
      ),
    ),
  );
  assert.throws(() => checkABI(source.replace('#[total]', '// #[total]')));
});

test('reference MIR refines step, including controls, and rejects the implementation mutation', () => {
  const { normal, mutant, report } = prove();
  const { call } = runtime(normal);
  assert.deepEqual(report.withoutToken.differences, {
    authorize: 0,
    sender_step: 8,
    receiver_step: 0,
  });
  assert.equal(call('authorize', false, true, true, true, true, false), 5);
  assert.equal(call('authorize', true, false, true, false, true, false), 5);
  assert.equal(call('authorize', true, true, false, true, true, false), 5);
  assert.equal(call('authorize', true, true, true, true, false, true), 6);
  assert.equal(
    call(
      'sender_step',
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
      false,
      true,
      true,
      true,
    ),
    7,
  );
  assert.equal(call('receiver_step', false, true, true, false), 9);
  assert.throws(() => call('receiver_step', false, true, true));
  const corpus = generate();
  const { runs, summary } = compareRuns(corpus, normal);
  assert.deepEqual(summary.calls, {
    authorize: 428,
    sender_step: 976,
    receiver_step: 634,
  });
  assert.equal(runs.length, 216);
  assert.equal(mutation(corpus.inputs, runs, mutant).length, 3);
  const bad = structuredClone(runs);
  bad[0].steps[1].row.retryCount++;
  assert.throws(
    () =>
      compareRuns(corpus, normal, bad.map((r) => JSON.stringify(r)).join('\n')),
    /step 2 A.timeout/,
  );
  assert.throws(() => compareRuns(corpus, normal, '[]\n'), /PostgreSQL/);
  assert.throws(
    () =>
      compareRuns(
        corpus,
        normal,
        runs
          .with(1, runs[0])
          .map((r) => JSON.stringify(r))
          .join('\n'),
      ),
    /duplicate/,
  );
});
