import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { cpus, platform, arch } from 'node:os';
import { join, resolve } from 'node:path';
import { settings } from './guard';
import { isolated } from './runtime';
import { delivery } from './delivery';
import { producer } from './producer';
import { sustained, scaling } from './load';
import { failures } from './failures';
import { resources } from './resources';

const config = settings(process.argv.slice(2));
const pkg = resolve(__dirname, '../node_modules/@nestarc/outbox');
function version(path: string) {
  return JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
    .version as string;
}
function digest(root: string, include: RegExp) {
  const hash = createHash('sha256');
  for (const path of readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((name) => include.test(name))
    .sort()) {
    hash.update(path).update(readFileSync(join(root, path)));
  }
  return hash.digest('hex');
}

async function run() {
  assert.equal(require.resolve('@nestarc/outbox'), join(pkg, 'dist/index.js'));
  const database = await isolated(
    config,
    async ({ db }) =>
      (
        await db.query(`SELECT
    current_setting('server_version') AS postgres, current_setting('fsync') AS fsync,
    current_setting('synchronous_commit') AS synchronous_commit,
    current_setting('shared_buffers') AS shared_buffers`)
      ).rows[0],
  );
  const environment = {
    node: process.version,
    platform: platform(),
    arch: arch(),
    cpu: cpus()[0]?.model,
    logicalCpus: cpus().length,
    dependencies: Object.fromEntries(
      [
        '@nestjs/core',
        '@nestjs/schedule',
        '@prisma/client',
        '@prisma/adapter-pg',
        'pg',
      ].map((name) => [
        name,
        version(join(process.cwd(), 'node_modules', name)),
      ]),
    ),
    database,
    image: process.env.BENCH_IMAGE,
    outbox: version(pkg),
    tarball: process.env.BENCH_INTEGRITY,
    runtimeSha256: digest(pkg, /\.(js|sql)$/),
    benchSha256: digest(join(__dirname), /\.ts$/),
  };
  const results = [];
  for (let index = 0; index < config.runs; index++) {
    const run: Record<string, unknown> = {};
    const measure = async <T>(
      name: string,
      fn: Parameters<typeof isolated<T>>[1],
    ) => {
      const start = performance.now();
      run[name] = await isolated(config, fn);
      console.log(
        `[${index + 1}/${config.runs}] ${name} complete (${((performance.now() - start) / 1000).toFixed(1)}s)`,
      );
    };
    await measure('producer', producer);
    for (const mode of [
      'manual',
      'manualBatch',
      'default',
      'short',
      'notify',
      'burst',
    ] as const)
      await measure(mode, (f) => delivery(f, mode));
    for (const rate of config.rates)
      await measure('load' + rate, (f) => sustained(f, rate));
    for (const workers of [1, 2, 4])
      await measure('workers' + workers, (f) => scaling(f, workers));
    console.log(
      'Injecting intentional retry, terminal failure and worker exit',
    );
    await measure('failures', failures);
    await measure('resources', resources);
    results.push(run);
  }
  const { output, ...workload } = config;
  const json = JSON.stringify(
    {
      schemaVersion: 1,
      completedAt: new Date().toISOString(),
      environment,
      workload,
      results,
    },
    null,
    2,
  );
  const explicit = process.argv.includes('--output');
  if (explicit) assert(!existsSync(output));
  writeFileSync(output, json + '\n', { flag: explicit ? 'wx' : 'w' });
  console.log(`Verified ${results.length} run(s). Results in ${output}`);
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
