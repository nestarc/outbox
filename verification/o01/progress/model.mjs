import assert from 'node:assert/strict';
import { corpus } from '../pinned.mjs';
import { predict } from '../workflow/model.mjs';

// The outcome obligation is chosen from the scenario, independently of
// both predict() and the observed DB result. It is never sent to the driver.
const obligations = {
  fresh: 'deliver',
  secondFailure: 'deliver',
  proven: 'deliver',
  late: 'deliver',
  prior: 'recover',
  recheck: 'recover',
  unknown: 'hold',
  unbounded: 'hold',
  changed: 'conflict',
  lateChanged: 'conflict',
  revoked: 'deny',
};
const admissions = {
  direct: ['x.submit'],
  overlap: ['x.race'],
  expiry: ['x.expire', 'x.submit'],
  lost: ['x.lose', 'x.submit'],
  reissued: [
    'grant.revoke',
    'grant.issue',
    'x.submit',
    'y.approve',
    'y.submit',
  ],
};

export function schedules() {
  const paths = [];
  for (const [variant, commands] of Object.entries(admissions)) {
    for (const scenario of Object.keys(obligations)) {
      if (scenario === 'revoked') continue;
      const delayed = [
        'prior',
        'changed',
        'late',
        'lateChanged',
        'unknown',
        'recheck',
      ].includes(scenario);
      const first = delayed
        ? ['changed', 'lateChanged'].includes(scenario)
          ? 'h0'
          : 'h1'
        : null;
      const protectedKey = ![
        'proven',
        'unknown',
        'recheck',
        'unbounded',
      ].includes(scenario);
      const singleDelivery = ['proven', 'unknown', 'recheck'].includes(
        scenario,
      );
      const steps = delayed ? ['A.open', 'A.timeout'] : ['A.fail'];
      steps.push('B.fail', 'x.approve');
      if (['prior', 'changed'].includes(scenario))
        steps.push('A.commit', 'inbox.delete');
      steps.push(...commands);
      if (scenario === 'secondFailure')
        steps.push('R.fail', 'z.approve', 'z.submit', 'S.deliver');
      if (['fresh', 'proven'].includes(scenario)) steps.push('R.deliver');
      if (['late', 'lateChanged'].includes(scenario))
        steps.push('A.commit', 'inbox.delete', 'R.deliver');
      if (scenario === 'unknown') steps.push('A.commit');
      if (scenario === 'recheck') {
        const prior = variant === 'reissued' ? 'y' : 'x';
        steps.push('A.commit', prior + '.submit', 'z.approve', 'z.submit');
      }
      paths.push({
        id: scenario + '/' + variant,
        commands: steps,
        first,
        protectedKey,
        singleDelivery,
      });
    }
  }
  paths.push({
    id: 'revoked/deny',
    first: null,
    protectedKey: true,
    singleDelivery: false,
    commands: ['A.fail', 'B.fail', 'x.approve', 'grant.revoke', 'x.submit'],
  });
  return paths;
}

export function assess(runs) {
  const stats = { deliver: 0, recover: 0, hold: 0, conflict: 0, deny: 0 };
  const paths = schedules();
  assert.equal(runs.length, paths.length);
  for (const [index, { id, trace }] of runs.entries()) {
    const [scenario] = id.split('/');
    const category = obligations[scenario];
    const path = paths[index];
    assert.equal(id, path.id);
    assert.deepEqual(
      trace.map((s) => s.command),
      path.commands,
      id,
    );
    const last = trace.at(-1);
    const { sender: s, receiver: r } = last;
    const outcomes = Object.values(s.actions);
    const lateConflict = scenario === 'lateChanged';
    for (const step of trace) {
      assert.ok(step.receiver.effects.length <= 1, id);
      assert.equal(
        step.sender.queued,
        Object.values(step.sender.actions).filter((a) => a === 'queued').length,
        id,
      );
    }
    const expectedQueues =
      category === 'deliver'
        ? scenario === 'secondFailure'
          ? 2
          : 1
        : Number(lateConflict);
    assert.equal(s.queued, expectedQueues, id);
    assert.equal(s.status, category === 'deliver' ? 'SENT' : 'FAILED', id);
    assert.equal(
      s.token,
      category === 'deliver' ? null : lateConflict ? 'F2' : 'F1',
      id,
    );
    if (category === 'deliver' || category === 'recover') {
      assert.deepEqual(
        r.effects,
        [{ fingerprint: 'h1', result: path.first ? 'result-A' : 'result-R' }],
        id,
      );
      if (category === 'deliver')
        assert.equal(
          last.reply,
          scenario === 'late' ? 'recovered' : 'committed',
          id,
        );
      else assert.ok(outcomes.includes('recovered'), id);
      if (scenario === 'recheck') {
        assert.equal(trace.at(-3).reply, 'replayed/manual', id);
        assert.equal(s.actions.z, 'recovered', id);
      }
    } else if (category === 'conflict') {
      assert.deepEqual(
        r.effects,
        [{ fingerprint: 'h0', result: 'result-A' }],
        id,
      );
      assert.ok(
        lateConflict
          ? last.reply === 'conflict'
          : outcomes.includes('conflict'),
        id,
      );
    } else if (category === 'hold') {
      assert.ok(outcomes.includes('manual'), id);
      assert.equal(r.effects.length, path.first ? 1 : 0, id);
    } else {
      assert.equal(last.reply, 'FORBIDDEN', id);
      assert.equal(r.effects.length, 0, id);
    }
    stats[category]++;
  }
  return stats;
}
export const load = (create = false) =>
  corpus(import.meta.url, schedules(), predict, create);
