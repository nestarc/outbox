import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { generate, jsonl } from '../paths/generate.mjs';
import { compareRuns, mutation } from './compare.mjs';
import { prove } from './prove.mjs';

const args = process.argv.slice(2);
assert.ok(
  !args.length || (args.length === 2 && args[0] === '--trace'),
  'Usage: node verification/o01/rattle/verify.mjs [--trace O01-4-JSONL]',
);
const corpus = generate();
const baseline = JSON.parse(
  readFileSync(new URL('../paths/results.json', import.meta.url), 'utf8'),
);
assert.equal(corpus.summary.inputSHA256, baseline.inputSHA256);
assert.equal(corpus.summary.expectedSHA256, baseline.expectedSHA256);
const { normal, mutant, report } = prove();
const trace = args.length ? readFileSync(args[1], 'utf8') : undefined;
const { runs, summary } = compareRuns(corpus, normal, trace);
const violations = mutation(corpus.inputs, runs, mutant);
if (process.env.O01_MIR_TRACE_FILE)
  writeFileSync(process.env.O01_MIR_TRACE_FILE, jsonl(runs), { flag: 'wx' });
console.log(
  JSON.stringify(
    {
      method: 'Rattle reference MIR with a scalar AnTT interpreter',
      bazelVerdict: null,
      ...report,
      inputSHA256: corpus.summary.inputSHA256,
      runs: runs.length,
      steps: corpus.summary.steps,
      ...summary,
      violations,
    },
    null,
    2,
  ),
);
