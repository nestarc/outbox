import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createTransport } from './transport.mjs';

const require = createRequire(import.meta.url);
const { Action, ActionError, ActionsService } = require('@nestarc/actions');
const {
  PostgresActionStore,
  bindApproval,
} = require('@nestarc/actions/postgres');
const { IdempotencyLeaseLostError } = require('@nestarc/idempotency');
const actor = {
  tenantId: 'T',
  principalId: 'operator',
  agentId: 'agent',
  grantId: 'grant',
};
const human = { tenantId: 'T', approverId: 'reviewer' };

class Retry {
  constructor(admin, receiver, guard, protection) {
    Object.assign(this, { admin, receiver, guard, ...protection });
  }
  async preview({ input }, tx) {
    const failure = await this.admin.getFailure(tx, input.eventId);
    if (!failure) throw new ActionError('STALE_PLAN');
    this.reviewed = failure;
    return {
      version: failure.failureToken,
      summary: { eventId: failure.id, count: failure.retryCount },
    };
  }
  async execute({ actionId }, tx) {
    // One handler instance per request. Actions just revalidated the preview
    // against the approval digest. Only pass this exact token to the UPDATE.
    const { id, failureToken, payload } = this.reviewed;
    return this.guard(tx, async (guarded) => {
      const current = await guarded.query(
        "SELECT 1 FROM outbox_events WHERE tenant_id='T' AND id=$1 AND status='FAILED' AND failure_token=$2 FOR UPDATE",
        [id, failureToken],
      );
      if (current.rows.length !== 1) throw new ActionError('STALE_PLAN');
      const { receipt } = await this.receiver.read();
      if (receipt)
        return receipt.fingerprint === payload.fingerprint
          ? { decision: 'recovered', result: receipt.result }
          : { decision: 'conflict' };
      if (!this.protectedKey) {
        // Only this isolated one-event fixture can attest to a complete
        // two-attempt history AND a bounded single subsequent delivery.
        const {
          rows: [proof],
        } = await guarded.query(
          "SELECT count(*)=2 AND bool_and(outcome='rolledBack') AS safe FROM deliveries",
        );
        if (!this.singleDelivery || !proof.safe) return { decision: 'manual' };
      }
      const { outcome } = await this.admin.retryIfUnchanged(
        guarded,
        id,
        failureToken,
      );
      if (outcome !== 'applied') throw new ActionError('CONFLICT');
      await guarded.query(
        'INSERT INTO queue_log(event_id,failure_token,action_id) VALUES ($1,$2,$3)',
        [id, failureToken, actionId],
      );
      return { decision: 'queued' };
    });
  }
}
Action({
  name: 'ship.retry',
  permission: 'ship:retry',
  mode: 'write',
  parse(input) {
    if (Object.keys(input).length !== 1 || typeof input.eventId !== 'string')
      throw new ActionError('INVALID_INPUT');
    return input;
  },
})(Retry);

export async function install(pool) {
  for (const file of [
    '@nestarc/actions/sql/001-actions.sql',
    '@nestarc/actions/sql/003-approval-bindings.sql',
    '@nestarc/idempotency/sql/init.sql',
  ]) {
    await pool.query(await readFile(require.resolve(file), 'utf8'));
  }
  await pool.query(
    `CREATE TABLE queue_log (event_id uuid,failure_token uuid,action_id text UNIQUE NOT NULL,parent_xid text DEFAULT pg_current_xact_id()::text,seq bigint GENERATED ALWAYS AS IDENTITY, PRIMARY KEY(event_id,failure_token))`,
  );
}

export async function approvals(pool, admin, receiver, eventId, protection) {
  await pool.query(
    'TRUNCATE nestarc_actions, nestarc_action_events, nestarc_approval_bindings, idempotency_records, queue_log',
  );
  const store = new PostgresActionStore(pool);
  const submit = createTransport(pool);
  const ids = new Map();
  async function authorize(check, tx) {
    if (
      check.name !== 'ship.retry' ||
      check.permission !== 'ship:retry' ||
      check.input.eventId !== eventId ||
      !Object.keys(actor).every((k) => actor[k] === check.actor[k])
    )
      return false;
    const bind = ['approve', 'execute'].includes(check.phase);
    const {
      rows: [grant],
    } = await tx.query(
      'SELECT issuance,active FROM authority' + (bind ? ' FOR SHARE' : ''),
    );
    if (!grant.active) return false;
    if (bind) {
      if (check.approverId !== human.approverId) return false;
      await bindApproval(check, tx, { issuanceId: 'grant-' + grant.issuance });
    }
    return { allowed: true, version: 'v1' };
  }
  const build = (guard) =>
    new ActionsService([new Retry(admin, receiver, guard, protection)], {
      store,
      authorize,
    });
  async function approve(name) {
    const service = build();
    const plan = await service.propose(actor, 'ship.retry', name, { eventId });
    const { state } = await service.decide(human, plan.actionId, 'approve');
    ids.set(name, plan.actionId);
    return state;
  }

  async function request(name, op) {
    const id = ids.get(name);
    assert.ok(id);
    const key = op === 'reuse' ? 'key-x' : 'key-' + name;
    let staged = false;
    if (op === 'rollback')
      await pool.query(
        "ALTER TABLE nestarc_action_events ADD CONSTRAINT reject_audit CHECK (state<>'executed')",
      );
    try {
      const result = await submit(key, id, async (guard) => {
        if (op === 'race') {
          await assert.rejects(
            submit(key, id, () => assert.fail('Duplicate handler')),
            (e) => e.getStatus?.() === 409,
          );
        }
        if (op === 'expire') {
          const expired = await pool.query(
            "UPDATE idempotency_records SET expires_at=clock_timestamp()-interval '1 second' WHERE status='PROCESSING'",
          );
          assert.equal(expired.rowCount, 1);
        }
        const action = await build(async (tx, work) => {
          const value = await guard(tx, work);
          staged = value.decision === 'queued';
          return value;
        }).execute(actor, id);
        assert.equal(action.state, 'executed');
        return action.actionId;
      });
      if (op === 'lose') return 'unknown'; // Suppress the completed response.
      // Even a cache hit carries only an ID. Inspect through a fresh service.
      const action = await build().get(actor, result.actionId);
      const { decision } = action.result;
      if (decision === 'recovered')
        assert.equal(action.result.result, 'result-A');
      return (result.replayed ? 'replayed/' : '') + decision;
    } catch (error) {
      if (
        op === 'rollback' &&
        error.code === '23514' &&
        error.constraint === 'reject_audit'
      ) {
        assert.ok(staged);
        return 'rolledBack';
      }
      if (error instanceof IdempotencyLeaseLostError) return 'lostLease';
      if (op === 'reuse' && error.getStatus?.() === 422) return 'keyConflict';
      if (
        error instanceof ActionError &&
        ['FORBIDDEN', 'STALE_PLAN', 'APPROVAL_REQUIRED'].includes(error.code)
      )
        return error.code;
      throw error;
    } finally {
      if (op === 'rollback')
        await pool.query(
          'ALTER TABLE nestarc_action_events DROP CONSTRAINT reject_audit',
        );
    }
  }
  async function snapshot() {
    const [actions, cache, queue] = await pool.query(`
      SELECT a.business_key AS name,a.state,a.result, a.xmin::text AS xid, e.xmin::text AS audit,
        b.issuance_id FROM nestarc_actions a JOIN nestarc_approval_bindings b USING(tenant_id,action_id)
        LEFT JOIN nestarc_action_events e ON e.action_id=a.action_id AND e.state='executed'
        ORDER BY a.business_key;
      SELECT response_body FROM idempotency_records WHERE status='COMPLETED';
      SELECT q.action_id, q.parent_xid,q.xmin::text AS xid, o.xmin::text AS current_xid, o.status FROM queue_log q
        JOIN outbox_events o ON q.event_id=o.id ORDER BY q.seq`);
    assert.equal(actions.rows.length, ids.size);
    for (const row of actions.rows) {
      if (row.state === 'executed') assert.equal(row.audit, row.xid);
      else assert.equal(row.audit, null);
      if (row.result?.decision === 'queued') {
        const entry = queue.rows.find((q) => q.action_id === ids.get(row.name));
        assert.equal(entry.parent_xid, row.xid);
      }
    }
    assert.equal(
      queue.rowCount,
      actions.rows.filter((a) => a.result?.decision === 'queued').length,
    );
    if (queue.rows.at(-1)?.status === 'PENDING')
      assert.equal(queue.rows.at(-1).current_xid, queue.rows.at(-1).xid);
    for (const { response_body } of cache.rows)
      assert.ok(
        [...ids.values()].some(
          (value) =>
            response_body ===
            '@nestarc/idempotency:replay:v1:' +
              JSON.stringify({ kind: 'json', value }),
        ),
      );
    return {
      actions: Object.fromEntries(
        actions.rows.map((r) => [r.name, r.result?.decision ?? r.state]),
      ),
      cached: cache.rowCount,
      queued: queue.rowCount,
    };
  }
  return { approve, request, snapshot };
}
