import assert from 'node:assert/strict';

const faults = Object.entries({
  before: 'crashBefore',
  after: 'crashAfter',
  lost: 'loseReply',
});
const committed = faults.filter(([name]) => name !== 'before');
const review = (op) => [op + '.approve', op + '.read'];
const queue = (op) => [op + '.apply', op + '.commit'];
const failure = (first) => [
  first,
  'A.timeout',
  'B.send',
  'B.rollback',
  'B.report',
];
const clean = [...failure('A.send'), 'A.rollback'];
const finish = ['S.send', 'S.commit', 'S.report'];
const restart = ['worker.kill', 'worker.restart', 'worker.probe'];
const reboot = [...restart, 'worker.expire', 'S.reclaim'];

function insertAfter(commands, anchor, command) {
  const index = commands.indexOf(anchor);
  assert.notEqual(index, -1, anchor);
  return commands.toSpliced(index + 1, 0, command);
}

function response(receiver, lookup, sender = 'commit') {
  return [
    ...clean,
    'A.confirmRollback',
    ...review('x'),
    'x.apply',
    'x.' + sender,
    'R.send',
    'R.' + receiver,
    'R.timeout',
    'x.apply',
    'y.approve',
    'y.' + lookup,
    ...queue('y'),
    ...finish,
  ];
}

// Construct the required inputs independently of AnTT's order and replies.
function schedules() {
  const expected = new Map();
  function add(id, commands, keyAvailable = true) {
    expected.set(JSON.stringify([keyAvailable, commands]), id);
  }

  const reviewed = [...clean, ...review('x')];
  for (const [name, fault] of faults) {
    add(`sender/${name}/same`, [
      ...reviewed,
      'x.apply',
      'x.' + fault,
      'x.read',
      ...queue('x'),
      ...finish,
    ]);
    add(`sender/${name}/race`, [
      ...reviewed,
      ...review('y'),
      'x.apply',
      'y.apply',
      'x.' + fault,
      ...queue('y'),
      'x.apply',
      ...finish,
    ]);
    add(`sender/${name}/revoked`, [
      ...reviewed,
      'x.apply',
      'x.' + fault,
      'grant.revoke',
      'x.apply',
      'grant.issue',
      'x.apply',
      ...finish,
    ]);
  }

  for (const [name, fault] of committed) {
    add(`generation/${name}`, [
      ...reviewed,
      ...review('y'),
      'x.apply',
      'x.' + fault,
      'R.send',
      'R.rollback',
      'R.report',
      'x.apply',
      ...review('z'),
      ...queue('y'),
      ...queue('z'),
      ...finish,
    ]);
  }

  for (const [kind, first] of [
    ['same', 'A.send'],
    ['changed', 'A.sendOther'],
  ]) {
    const receiver = [
      ...failure(first),
      ...review('x'),
      ...queue('x'),
      'R.send',
      'R.commit',
      'R.report',
    ];
    for (const [name, fault] of faults) {
      for (const [timing, anchor] of [
        ['before-read', 'x.approve'],
        ['after-read', 'x.read'],
        ['during-send', 'R.send'],
      ]) {
        add(
          `receiver/${kind}/${name}/${timing}`,
          insertAfter(receiver, anchor, 'A.' + fault),
        );
      }
    }

    const worker = [first, ...reboot, 'S.commit', 'S.report'];
    for (const [timing, anchor, end] of [
      ['before-kill', first, 'A.commit'],
      ['while-down', 'worker.kill', 'A.commit'],
      ['during-send', 'S.reclaim', 'A.commit'],
      ['rollback', 'S.reclaim', 'A.rollback'],
    ]) {
      add(`worker/${kind}/${timing}`, insertAfter(worker, anchor, end));
    }
  }

  for (const [name, fault] of faults) {
    for (const lookup of ['read', 'miss']) {
      add(`response/${name}/${lookup}`, response(fault, lookup));
    }
    add(`unprotected/${name}`, response(fault, 'miss'), false);
  }
  for (const [x, sender] of committed) {
    for (const [r, receiver] of committed) {
      add(`both/${x}/${r}`, response(receiver, 'miss', sender));
    }
  }

  const queued = [...reviewed, ...queue('x')];
  add('worker/claimed', ['A.claim', ...reboot, 'S.commit', 'S.report']);
  add('worker/after-sent', [...queued, ...finish, ...restart]);
  add('worker/queued', [
    ...queued,
    'R.send',
    'R.commit',
    ...reboot,
    'S.commit',
    'S.report',
  ]);
  assert.equal(expected.size, 53);
  return expected;
}

export function identify(paths) {
  const expected = schedules();
  const ids = paths.map(({ keyAvailable, commands }, i) => {
    const input = JSON.stringify([keyAvailable, commands]);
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
  assert.equal(new Set(ids).size, 53);
  assert.equal(
    paths.reduce((n, path) => n + path.commands.length, 0),
    841,
  );
  return ids;
}
