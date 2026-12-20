import assert from 'node:assert/strict';

const operator = (op, g) => (g === 1 ? op : op + g);
const failure = (g) => [`R${g}.send`, `R${g}.rollback`, `R${g}.report`];

function reviews(g) {
  const [x, y, z] = ['x', 'y', 'z'].map((op) => operator(op, g));
  return [
    x + '.approve',
    y + '.approve',
    z + '.approve',
    z + '.read',
    y + '.read',
    x + '.read',
  ];
}

function race(order, g, rollbacks) {
  const ops = [...order].map((op) => operator(op, g));
  const commands = [...reviews(g), ...ops.map((op) => op + '.apply')];
  for (const [index, op] of ops.entries()) {
    if (index > 0) commands.push(op + '.apply');
    commands.push(op + (index < rollbacks ? '.rollback' : '.commit'));
  }
  if (rollbacks === 3) commands.push(ops[0] + '.apply', ops[0] + '.commit');
  return commands;
}

// Construct the required inputs independently of AnTT's order and replies.
function schedules() {
  const expected = new Map();
  function add(
    id,
    body,
    first = 'A.send',
    after = 'B.report',
    end = 'A.rollback',
  ) {
    const commands = [
      first,
      'A.timeout',
      'B.send',
      'B.rollback',
      'B.report',
      ...body,
      'S.send',
      'S.commit',
      'S.report',
    ];
    const anchor = commands.indexOf(after);
    assert.notEqual(anchor, -1, id);
    commands.splice(anchor + 1, 0, end);
    expected.set(JSON.stringify(commands), id);
  }

  for (const order of ['xyz', 'xzy', 'yxz', 'yzx', 'zxy', 'zyx']) {
    for (let n = 0; n <= 3; n++) add(`race/${order}/${n}`, race(order, 1, n));
    const [i, j, k] = order;
    add(`repeat/${order}`, [
      ...race(order, 1, 0),
      ...failure(1),
      ...race(order, 2, 1),
      ...failure(2),
      i + '.apply',
      j + '2.apply',
      ...race(order, 3, 2),
      k + '3.apply',
    ]);
  }

  const rounds = [1, 2, 3];
  const prefix = rounds.flatMap((g) => {
    const x = operator('x', g);
    return [...reviews(g), x + '.apply', x + '.commit', ...failure(g)];
  });
  for (const g of rounds) {
    for (const h of rounds) {
      if (g === h) continue;
      const y = operator('y', g);
      const z = operator('z', h);
      add(`mixed/${g}-${h}`, [
        ...prefix,
        'x.apply',
        'x2.apply',
        'x3.apply',
        'x4.approve',
        'x4.read',
        'x4.apply',
        y + '.apply',
        z + '.apply',
        'x4.rollback',
        y + '.apply',
        y + '.commit',
        z + '.apply',
        z + '.commit',
        'x4.apply',
        'x4.commit',
      ]);
    }
  }

  const late = [...prefix, ...race('xyz', 4, 2)];
  for (const kind of ['same', 'changed']) {
    const first = kind === 'same' ? 'A.send' : 'A.sendOther';
    for (const [timing, after, end] of [
      ['after-read', 'x4.read', 'A.commit'],
      ['while-locked', 'z4.apply', 'A.commit'],
      ['during-send', 'S.send', 'A.commit'],
      ['rollback', 'S.send', 'A.rollback'],
    ]) {
      add(`late/${kind}/${timing}`, late, first, after, end);
    }
  }
  assert.equal(expected.size, 44);
  return expected;
}

export function identify(paths) {
  const expected = schedules();
  const ids = paths.map(({ commands }, i) => {
    const input = JSON.stringify(commands);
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
  assert.equal(new Set(ids).size, 44);
  assert.equal(
    paths.reduce((n, path) => n + path.commands.length, 0),
    1714,
  );
  return ids;
}
