import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { defer, firstValueFrom } from 'rxjs';

const require = createRequire(import.meta.url);
const { Reflector } = require('@nestjs/core');
const {
  ExecutionContextHost,
} = require('@nestjs/core/helpers/execution-context-host');
const {
  Idempotent,
  IdempotencyInterceptor,
  requireIdempotencyLease,
} = require('@nestarc/idempotency');
const { PostgresStorage } = require('@nestarc/idempotency/postgres');

class RetryController {
  submit() {}
}
const controller = RetryController.prototype;
Idempotent()(
  controller,
  'submit',
  Object.getOwnPropertyDescriptor(controller, 'submit'),
);

// Exercise the real HTTP interceptor without a listening server. A second
// live request gets 409, reuse for a different action gets 422. Forced expiry
// before either ownership check raises IdempotencyLeaseLostError (409).
export function createTransport(pool) {
  const storage = new PostgresStorage({ pool });
  const interceptor = new IdempotencyInterceptor(new Reflector(), storage, {
    storage,
    scope: () => ['T', 'operator'],
    replayHeaders: false,
  });

  return async function submit(key, actionId, submitAction) {
    const req = {
      method: 'POST',
      originalUrl: '/retry',
      headers: { 'idempotency-key': key },
      body: { actionId },
    };
    const res = {
      statusCode: 202,
      status(code) {
        this.statusCode = code;
      },
      setHeader() {},
    };
    const context = new ExecutionContextHost(
      [req, res],
      RetryController,
      controller.submit,
    );
    // Join the Actions session only when its handler actually mutates the
    // outbox. The outer transaction must commit before submitAction resolves.
    const guard = (tx, work) =>
      storage.withLeaseInTransaction(requireIdempotencyLease(req), tx, work);
    let replayed = true;
    const body = await firstValueFrom(
      interceptor.intercept(context, {
        handle: () =>
          defer(async () => {
            replayed = false;
            assert.equal(await submitAction(guard), actionId);
            // Look up protected results with fresh authorization outside
            // this interceptor, even when the request is a cache hit.
            return actionId;
          }),
      }),
    );
    assert.equal(res.statusCode, 202);
    assert.equal(body, actionId);
    return { actionId: body, replayed };
  };
}
