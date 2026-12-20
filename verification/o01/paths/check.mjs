import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { hash, jsonl } from '../jsonl.mjs';
import { simulate } from '../model.mjs';
import { compare, observe } from './compare.mjs';

// Expectations never enter the DB runner. Compare both the frozen projection
// and all host state before writing any evidence.
export async function check(
  t,
  { inputs, expected, summary, previous },
  { raw, calls },
  summarize,
  extra,
) {
  t.diagnostic('Outbox ' + JSON.stringify(calls));
  assert.equal(raw.length, inputs.length);
  assert.equal(raw.length, expected.length);
  const observed = raw.map(({ policy, id, trace }, i) => {
    const { keyAvailable, commands } = inputs[i];
    assert.equal(policy, inputs[i].policy);
    assert.equal(id, inputs[i].id);
    const steps = trace.map(observe);
    compare(inputs[i], steps, expected[i].steps, 'PostgreSQL vs frozen JSONL');
    const reference = simulate(commands, policy, inputs[i]);
    compare(inputs[i], trace, reference.trace, 'PostgreSQL vs JS');
    return { policy, id, keyAvailable, steps };
  });
  const evidence = jsonl(observed);
  const full = jsonl(raw);
  const observedSHA256 = hash(evidence);
  assert.equal(observedSHA256, summary.expectedSHA256);

  const policies = {};
  for (const policy of ['A', 'B', 'C', 'D']) {
    const runs = observed.filter((run) => run.policy === policy);
    policies[policy] = summarize(runs, policy);
    t.diagnostic(policy + ' ' + JSON.stringify(policies[policy]));
  }
  const result = {
    ...summary,
    calls,
    observedSHA256,
    fullTraceSHA256: hash(full),
    ...extra?.(raw),
    policies,
  };
  // Check every reproduced metric, including full host state, against the
  // original run. Its proof metadata does not belong in a replay report.
  for (const [key, value] of Object.entries(result))
    assert.deepEqual(value, previous[key], 'Historical ' + key);
  t.diagnostic(`${result.runs} runs, ${result.steps} steps matched`);
  t.diagnostic('Observation SHA-256 ' + observedSHA256);
  t.diagnostic('Full trace SHA-256 ' + result.fullTraceSHA256);
  if (process.env.O01_TRACE_FILE)
    await writeFile(process.env.O01_TRACE_FILE, evidence, { flag: 'wx' });
  if (process.env.O01_FULL_TRACE_FILE)
    await writeFile(process.env.O01_FULL_TRACE_FILE, full, { flag: 'wx' });
  if (process.env.O01_RESULTS_FILE)
    await writeFile(
      process.env.O01_RESULTS_FILE,
      JSON.stringify(result, null, 2) + '\n',
      { flag: 'wx' },
    );
}
