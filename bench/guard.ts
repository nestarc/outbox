import assert from 'node:assert/strict';

const tokenPattern = /^[a-f0-9]{24}$/;

// Only the launcher can supply the ephemeral container's token and port.
// Compare the whole URL to avoid libpq overrides (host, options, service, etc).
export function benchUrl(schema: string): string {
  const { BENCH_TOKEN: token = '', BENCH_PORT: port = '' } = process.env;
  assert(
    tokenPattern.test(token) && /^probe_[a-f0-9]{24}$/.test(schema),
    'Invalid benchmark identity',
  );
  assert(
    /^\d+$/.test(port) && +port >= 1024 && +port <= 65535,
    'Invalid benchmark port',
  );
  return `postgresql://bench:${token}@127.0.0.1:${port}/outbox_bench_${token}?options=-c%20search_path%3D${schema}`;
}

export function assertBenchUrl(url: string): void {
  const schema = url.split('%3D').at(-1)!;
  assert(url === benchUrl(schema), 'Refusing non-benchmark database');
}

export function settings(args: string[]) {
  const smoke = args.includes('--smoke');
  const config = {
    smoke,
    runs: smoke ? 1 : 3,
    iterations: smoke ? 10 : 300,
    warmup: smoke ? 2 : 50,
    bytes: 1024,
    durationMs: smoke ? 700 : 10000,
    delayMs: smoke ? 2 : 10,
    rates: smoke ? [10, 50] : [20, 80, 150],
    output: smoke ? 'bench/smoke.json' : 'bench/latest.json',
  };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    assert(!seen.has(key), 'Repeated option ' + key);
    seen.add(key);
    if (key === '--smoke') continue;
    const raw = args[++i];
    if (key === '--output') {
      assert(
        raw?.endsWith('.json') && !raw.startsWith('-'),
        'Expected --output <file.json>',
      );
      config.output = raw;
      continue;
    }
    assert(!smoke, 'Smoke settings are fixed');
    const limits = {
      '--iterations': [1, 10000],
      '--warmup': [0, 1000],
      '--runs': [1, 10],
      '--bytes': [64, 65536],
    } as const;
    assert(Object.hasOwn(limits, key), 'Unknown benchmark option ' + key);
    const [lo, hi] = limits[key as keyof typeof limits];
    assert(
      /^\d+$/.test(raw) && +raw >= lo && +raw <= hi,
      `${key} must be an integer in [${lo}, ${hi}]`,
    );
    config[key.slice(2) as 'iterations' | 'warmup' | 'runs' | 'bytes'] =
      Number(raw);
  }
  return config;
}
export type Settings = ReturnType<typeof settings>;
