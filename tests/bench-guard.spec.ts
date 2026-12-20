import { assertBenchUrl, benchUrl, settings } from '../bench/guard';

describe('isolated benchmark', () => {
  const schema = 'probe_' + 'a'.repeat(24);
  const token = 'b'.repeat(24);

  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      DATABASE_URL: 'postgresql://db.example.com/application',
      BENCH_TOKEN: token,
      BENCH_PORT: '52502',
    });
  });

  it('constructs only a local, per-run database and schema', () => {
    const url = benchUrl(schema);
    expect(url).toBe(
      `postgresql://bench:${token}@127.0.0.1:52502/outbox_bench_${token}?options=-c%20search_path%3D${schema}`,
    );
    expect(() => assertBenchUrl(url)).not.toThrow();
    for (const other of [
      process.env.DATABASE_URL!,
      url.replace('127.0.0.1', 'db.example.com'),
      url.replace('52502', '5432'),
      url.replace('outbox_bench_' + token, 'application'),
      url.replace('options=', 'host=db.example.com&options='),
      url + '&options=-c%20search_path%3Dpublic',
    ]) {
      expect(() => assertBenchUrl(other)).toThrow();
    }
  });

  it('requires the launcher identity and a valid port', () => {
    expect(() => benchUrl('public')).toThrow();
    for (const port of ['', '80', '65536', '5555/other']) {
      process.env.BENCH_PORT = port;
      expect(() => benchUrl(schema)).toThrow();
    }
    process.env.BENCH_PORT = '52502';
    delete process.env.BENCH_TOKEN;
    expect(() => benchUrl(schema)).toThrow();
  });

  it('keeps smoke settings separate from measured runs', () => {
    expect(settings([])).toMatchObject({
      runs: 3,
      smoke: false,
      output: 'bench/latest.json',
    });
    expect(settings(['--smoke'])).toMatchObject({
      runs: 1,
      smoke: true,
      output: 'bench/smoke.json',
    });
    expect(
      settings([
        '--iterations',
        '20',
        '--runs',
        '1',
        '--warmup',
        '0',
        '--bytes',
        '64',
        '--output',
        'r.json',
      ]),
    ).toMatchObject({
      iterations: 20,
      runs: 1,
      warmup: 0,
      bytes: 64,
      output: 'r.json',
    });
  });

  it('rejects missing, ambiguous, unsafe and unknown options', () => {
    for (const args of [
      ['--output'],
      ['--output', 'README.md'],
      ['--runs', '0'],
      ['--iterations', '2.1'],
      ['--warmup', 'NaN'],
      ['--bytes', '65537'],
      ['--runs', '2', '--runs', '1'],
      ['--smoke', '--bytes', '128'],
      ['--database', process.env.DATABASE_URL!],
    ]) {
      expect(() => settings(args)).toThrow();
    }
  });
});
