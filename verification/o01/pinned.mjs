import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { hash, jsonl } from './jsonl.mjs';

// New studies keep separate immutable fixtures. Only the independent JS
// model can create them, and only into an empty destination.
export function corpus(base, inputs, predict, create = false) {
  const expected = inputs.map((input) => ({
    id: input.id,
    trace: predict(input),
  }));
  assert.equal(new Set(inputs.map((i) => i.id)).size, inputs.length);
  assert.ok(inputs.length && expected.every((e) => e.trace.length > 0));
  const files = {
    'inputs.jsonl': jsonl(inputs),
    'expected.jsonl': jsonl(expected),
  };
  files.SHA256SUMS = Object.entries(files)
    .map(([name, bytes]) => hash(bytes) + '  ' + name + '\n')
    .join('');
  const parsed = [];
  for (const [name, bytes] of Object.entries(files)) {
    const dest = new URL(name, base);
    if (create) writeFileSync(dest, bytes, { flag: 'wx' });
    const saved = readFileSync(dest);
    assert.ok(
      saved.equals(Buffer.from(bytes)),
      name + ' differs from independent model or checksum',
    );
    if (name.endsWith('.jsonl'))
      parsed.push(
        saved
          .toString()
          .trimEnd()
          .split('\n')
          .map((row) => JSON.parse(row)),
      );
  }
  return { inputs: parsed[0], expected: parsed[1] };
}

export function compare(t, { expected }, observed) {
  assert.equal(observed.length, expected.length);
  let steps = 0;
  for (const [i, run] of observed.entries()) {
    const reference = expected[i];
    assert.equal(run.id, reference.id);
    assert.equal(run.trace.length, reference.trace.length, run.id);
    for (const [n, step] of run.trace.entries()) {
      assert.deepEqual(
        step,
        reference.trace[n],
        run.id + ' step ' + (n + 1) + ' ' + reference.trace[n].command,
      );
      steps++;
    }
  }
  const bytes = jsonl(observed);
  assert.equal(hash(bytes), hash(jsonl(expected)));
  if (process.env.O01_TRACE_FILE)
    writeFileSync(process.env.O01_TRACE_FILE, bytes, { flag: 'wx' });
  t.diagnostic(
    observed.length + ' paths, ' + steps + ' steps, SHA-256 ' + hash(bytes),
  );
}
