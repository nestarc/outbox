import { test } from 'node:test';
import { Logger } from '@nestjs/common';
import { compare } from '../pinned.mjs';
import { execute } from '../workflow/execute.mjs';
import { load, assess } from './model.mjs';

test('O01-9 / bounded progress and necessary holds under five request schedules', async (t) => {
  Logger.overrideLogger(false);
  const fixture = load();
  const observed = await execute(t, fixture.inputs);
  compare(t, fixture, observed);
  t.diagnostic(JSON.stringify(assess(observed)));
});
