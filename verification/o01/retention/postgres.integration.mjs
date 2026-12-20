import { test } from 'node:test';
import { Logger } from '@nestjs/common';
import { compare } from '../pinned.mjs';
import { execute } from './execute.mjs';
import { load } from './model.mjs';

test('O01-7 / Outbox redelivery after Inbox cleanup', async (t) => {
  Logger.overrideLogger(false);
  const fixture = load();
  compare(t, fixture, await execute(t, fixture.inputs));
});
