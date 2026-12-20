import assert from 'node:assert/strict';
import { schedules } from '../model.mjs';

// The same commands can run with and without receiver key protection.
const key = (commands, available) => JSON.stringify([available, commands]);

// Check AnTT's inputs independently of its replies. The first occurrence
// of each operator is approval, the second is the completion lookup.
export function identify(paths) {
  const expected = new Map();
  for (const { id, commands, keyAvailable = true } of schedules()) {
    expected.set(key(commands, keyAvailable), id);
  }
  assert.equal(expected.size, 32);

  for (const order of ['xxyy', 'xyxy', 'xyyx', 'yxxy', 'yxyx', 'yyxx']) {
    const reviews = [...order].map(
      (op, i) => op + (order.indexOf(op) === i ? '.approve' : '.read'),
    );
    for (const [first, other] of [
      ['x', 'y'],
      ['y', 'x'],
    ]) {
      for (const end of ['commit', 'rollback']) {
        const input = key(
          [
            'A.send',
            'A.timeout',
            'B.send',
            'B.rollback',
            'B.report',
            'A.rollback',
            ...reviews,
            first + '.apply',
            other + '.apply',
            first + '.' + end,
            other + '.apply',
            other + '.commit',
            'R.send',
            'R.commit',
            'R.report',
          ],
          true,
        );
        if (order === 'xxyy' && first === 'x') {
          assert.equal(expected.get(input), 'race-' + end);
        } else {
          expected.set(input, `race/${order}/${first}-${end}`);
        }
      }
    }
  }
  assert.equal(expected.size, 54);
  const ids = paths.map(({ commands, keyAvailable }, i) => {
    const input = key(commands, keyAvailable);
    const id = expected.get(input);
    assert.ok(id, `Duplicate or unexpected path ${i + 1}: ${input}`);
    expected.delete(input);
    return id;
  });
  assert.equal(
    expected.size,
    0,
    'Missing paths: ' + [...expected.values()].join(', '),
  );
  assert.equal(new Set(ids).size, 54);
  assert.equal(
    paths.reduce((n, p) => n + p.commands.length, 0),
    833,
  );
  return ids;
}
