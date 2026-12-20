import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The upstream reference front end resolves, types and elaborates each
// function, then uses the body spec's lowering to MIR. It does not discharge
// contracts. Reserve crate zero for core, with no library symbols in scope.
const adapter = `
from RattleReference.Prelude use Outcome, Result, Text, List, [], text, ◌∷◌, ◌>>=◌, try_map, pure, invalid
from RattleReference.Program.Crates use compile_crate
from RattleReference.Program.Linking use no_crates, Compiled
from RattleReference.Encoding.BuiltIn use Definition, of_code
from Rattle.limits.specs.TheConstants use DEFAULT_TYPE_DEPTH, DEFAULT_SEARCH_DEPTH, DEFAULT_MACRO_DEPTH
from RattleReference.Names.Items use item
use RattleLanguage.Syntax as Mir

abbrev named : Compiled → Definition → Result (Text × Mir.Function)
named c (of_code id f) = pure ((item c.items id).name, f)
named c _ = invalid "only function definitions allowed"

abbrev lower : Text → Outcome (List (Text × Mir.Function) × Unit {0})
lower source =
    let start = no_crates (record { max_type_depth = DEFAULT_TYPE_DEPTH })
            (record { search_depth = DEFAULT_SEARCH_DEPTH; max_macro_depth = DEFAULT_MACRO_DEPTH }) in
    let init = compile_crate start (record { name = text "core"; dependencies = []; files = [ ([], []) ] }) in
    let app = λ (ctx : Compiled). compile_crate ctx (record { name = text "app"; dependencies = []; files = [ ([], source) ] }) in
    (init >>= app >>= λ c. try_map c.definitions (named c)) tt

abbrev pub value : Outcome (List (Text × Mir.Function) × Unit {0})
`;

// Consume the entire normal form, including the list terminator and state.
// Keep each Mir.Function record verbatim apart from its module qualifiers.
function functions(output) {
  const prefix = 'RattleReference.Prelude.Actions.accepted (';
  const text = output.trim();
  if (!text.startsWith(prefix)) {
    throw new Error('Rattle reference rejected source: ' + text);
  }
  const entry = /\(((?:\d+ ∷ )+)\[\], (record \{generics = .*?\})\) ∷ /y;
  const definitions = [];
  let position = prefix.length;
  while (text[position] === '(') {
    entry.lastIndex = position;
    const match = entry.exec(text);
    assert.ok(match, 'Unexpected function in reference MIR');
    position = entry.lastIndex;
    const bytes = match[1].match(/\d+/g).map(Number);
    assert.ok(bytes.every((n) => n < 128));
    const name = Buffer.from(bytes).toString();
    assert.match(name, /^[A-Za-z_]\w*$/);
    const mir = match[2].replaceAll('Mir.', '');
    definitions.push({ name, mir });
  }
  assert.equal(text.slice(position), '[], record {})');
  assert.ok(definitions.length, 'No MIR functions');
  assert.equal(
    new Set(definitions.map((d) => d.name)).size,
    definitions.length,
  );
  return definitions;
}

export function lower(source) {
  assert.equal(typeof source, 'string');
  assert.ok(process.env.RATTLE_ROOT, 'Set RATTLE_ROOT to the rattle directory');
  const root = resolve(process.env.RATTLE_ROOT, 'reference');
  const project = 'antt-project.json';
  const config = JSON.parse(readFileSync(join(root, project), 'utf8'));
  assert.equal(config.name, 'RattleReference');
  assert.deepEqual(config['native-extensions'], ['nat', 'char', 'string']);
  const mounts = { RattleReference: root };
  for (const [name, path] of Object.entries(config.mounts)) {
    mounts[name] = resolve(root, path);
  }
  const antt = process.env.ANTT_BIN_DIR
    ? resolve(process.env.ANTT_BIN_DIR, 'antt')
    : 'antt';
  const cwd = mkdtempSync(join(tmpdir(), 'o01-reference-'));
  try {
    mkdirSync(join(cwd, 'src'));
    writeFileSync(
      join(cwd, project),
      JSON.stringify({ ...config, name: 'O01Reference', mounts }),
    );
    // Pass UTF-8 bytes as data, as in reference/tests/run.sh.
    const bytes = Buffer.from(source).join(', ');
    writeFileSync(
      join(cwd, 'src/Lib.antt'),
      adapter + 'value = lower [ ' + bytes + ' ]\n',
    );
    const run = spawnSync(
      antt,
      [
        'nf',
        '--no-cache',
        '--memory-limit',
        '3GiB',
        '--step-limit',
        '10000000000',
        'src/Lib.antt',
        'value',
      ],
      { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
    );
    if (run.error) throw run.error;
    if (run.status !== 0) {
      throw new Error(
        'antt nf failed (' +
          (run.signal ?? run.status) +
          ')\n' +
          run.stderr +
          run.stdout,
      );
    }
    return functions(run.stdout);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
