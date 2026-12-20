import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compareRuns } from '../rattle/compare.mjs';
import { prove } from '../rattle/prove.mjs';
import { generate } from './generate.mjs';

assert.equal(process.argv.length, 3, 'Pass the O01-5 observation JSONL file');
const db = readFileSync(process.argv[2], 'utf8');
const corpus = generate();
const { normal, report } = prove();
const { calls, hashes } = compareRuns(corpus, normal, db).summary;
const result = {
  method: 'Rattle reference MIR with a scalar AnTT interpreter',
  bazelVerdict: null,
  mirSHA256: report.mirSHA256,
  tableSHA256: report.checked.tableSHA256,
  inputSHA256: corpus.summary.inputSHA256,
  runs: corpus.summary.runs,
  steps: corpus.summary.steps,
  calls,
  hashes,
};
console.log(JSON.stringify(result, null, 2));
