import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { hash } from '../antt/tools.mjs';
import { simulate } from '../model.mjs';
import { compare, observe, counts } from '../paths/compare.mjs';
import { jsonl } from '../paths/generate.mjs';
import { functions } from './mir.mjs';
import { replay } from './replay.mjs';

// The normal form contains the result of executing the lowered MIR for
// every bit vector, in argument order. No policy or path ID is a table key.
export function runtime(tables) {
  const calls = {};
  function call(name, ...bits) {
    const [, arity] = functions[name];
    assert.equal(bits.length, arity, name);
    assert.ok(
      bits.every((b) => typeof b === 'boolean'),
      name,
    );
    const index = bits.reduce((n, b) => n * 2 + Number(b), 0);
    calls[name] = (calls[name] ?? 0) + 1;
    const result = tables[name][index];
    assert.ok(Number.isInteger(result) && result >= 0 && result <= 13, name);
    return result;
  }
  return { calls, call };
}

function record(input, steps) {
  const { policy, id, keyAvailable } = input;
  return { policy, id, keyAvailable, steps };
}

export function compareRuns({ inputs, expected, summary }, tables, trace) {
  const { calls, call } = runtime(tables);
  const runs = inputs.map((input) => record(input, replay(input, call)));
  const js = inputs.map((input) =>
    record(
      input,
      simulate(input.commands, input.policy, input).trace.map(observe),
    ),
  );
  const db =
    trace === undefined
      ? undefined
      : trace.trimEnd().split('\n').map(JSON.parse);
  const sources = { AnTT: expected, JS: js };
  if (db) sources.PostgreSQL = db;
  const digest = hash(jsonl(runs));
  const hashes = { mir: digest };
  for (const [name, rows] of Object.entries(sources)) {
    assert.equal(rows.length, inputs.length, name);
    for (const [i, run] of rows.entries()) {
      const { policy, id, keyAvailable } = inputs[i];
      assert.equal(run.policy, policy, name);
      assert.equal(
        run.id,
        id,
        name + ' duplicate, missing or reordered path ' + i,
      );
      assert.equal(run.keyAvailable, keyAvailable, name);
      compare(inputs[i], runs[i].steps, run.steps, 'MIR vs ' + name);
    }
    hashes[name] = hash(jsonl(rows));
    assert.equal(hashes[name], digest, name);
  }
  if (db) assert.equal(hash(trace), digest, 'Noncanonical PostgreSQL JSONL');
  assert.equal(digest, summary.expectedSHA256);
  const policies = {};
  for (const p of ['A', 'B', 'C', 'D'])
    policies[p] = counts(runs.filter((r) => r.policy === p));
  return { runs, summary: { calls, policies, hashes } };
}

export function mutation(inputs, runs, tables) {
  const { call } = runtime(tables);
  const violations = [];
  for (const [i, input] of inputs.entries()) {
    const steps = replay(input, call);
    const first = steps.findIndex(
      (s, j) => !isDeepStrictEqual(s, runs[i].steps[j]),
    );
    if (first < 0) continue;
    assert.equal(input.id, 'stale-f1');
    assert.equal(first, 15);
    assert.equal(runs[i].steps[first].reply.outcome, 'stale');
    assert.equal(steps[first].reply.outcome, 'applied');
    const commit = steps[first + 1].reply;
    assert.equal(commit.outcome, 'queued');
    assert.equal(commit.receipt.approvedToken, 'F1');
    assert.equal(commit.receipt.failureToken, 'F2');
    violations.push({
      policy: input.policy,
      id: input.id,
      firstStep: first + 1,
      command: steps[first].command,
      observed: steps[first].reply.outcome,
      expected: runs[i].steps[first].reply.outcome,
      commitStep: first + 2,
      receipt: commit.receipt,
    });
  }
  assert.deepEqual(
    violations.map((v) => v.policy),
    ['B', 'C', 'D'],
  );
  return violations;
}
