import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './model.mjs';
const { inputs, expected } = load();
const byId = (id) => expected.find((e) => e.id === id).trace;
const at = (id, command) => byId(id).find((s) => s.command === command);

test('O01-7 / same matrix per policy, all snapshots pinned', () => {
  for (const policy of 'ABCD') {
    const matrix = inputs.filter((i) => i.policy === policy);
    assert.equal(matrix.length, 46);
    assert.deepEqual(
      matrix.map((i) => i.id.slice(2)),
      inputs.slice(0, 46).map((i) => i.id.slice(2)),
    );
    const paths = expected.filter((e) => e.id.startsWith(policy + '/'));
    assert.equal(paths.flatMap((p) => p.trace).length, 436);
    assert.equal(
      paths.filter((p) => p.trace.at(-1).receiver.effects.length > 1).length,
      policy === 'D' ? 2 : 24,
    );
    for (const { id, trace } of paths) {
      for (const { sender, receiver } of trace) {
        assert.equal(sender.queued, Number(sender.consumed));
        if (policy === 'D' && !id.endsWith('/none'))
          assert.ok(receiver.effects.length <= 1);
      }
    }
  }
});
test('O01-7 / cleanup before commit and at exact cutoffs retains the receipt', () => {
  for (const op of ['purge', 'delete', 'boundary', 'before', 'purgeBoundary']) {
    const timing = ['purge', 'delete'].includes(op) ? 'inFlight' : 'auto';
    const id = 'A/h1/' + timing + '/' + op + '/full';
    assert.equal(at(id, op).reply, 0);
    assert.equal(at(id, 'R.send').reply, 'duplicate');
  }
  assert.equal(at('B/h0/auto/purge/full', 'R.send').reply, 'conflict');
  assert.equal(at('B/h1/auto/purge/full', 'R.send').receiver.purged, true);
});
test('O01-7 / no sender approval can protect an automatic retry after evidence loss', () => {
  const auto = 'D/h1/auto/delete/';
  const lost = at(auto + 'none', 'R.send');
  assert.equal(lost.sender.queued, 0);
  assert.equal(lost.receiver.effects.length, 2);
  assert.equal(at(auto + 'key', 'R.send').reply, 'manual');
  assert.equal(at(auto + 'full', 'R.send').reply, 'recovered');
  assert.equal(at('D/h0/auto/delete/full', 'R.send').reply, 'conflict');
  assert.equal(at('D/h1/beforeRead/delete/none', 'apply').reply, 'manual');
});
test('O01-7 / late commit after empty query needs a durable business receipt', () => {
  for (const policy of 'ABCD') {
    const id = policy + '/h1/afterRead/delete/full';
    assert.equal(at(id, 'read').reply, 'unknown');
    assert.equal(
      at(id, 'R.send').reply,
      policy === 'D' ? 'recovered' : 'committed',
    );
    assert.equal(byId(id).at(-1).sender.status, 'SENT');
  }
  assert.equal(at('D/h1/beforeRead/delete/full', 'apply').reply, 'result-A');
});
