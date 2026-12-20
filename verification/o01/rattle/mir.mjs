import assert from 'node:assert/strict';

export const functions = {
  authorize: ['permission', 6],
  sender_step: ['sender_delta', 12],
  receiver_step: ['receiver_delta', 4],
};

// Link only the narrow, total scalar ABI used in this experiment. Check
// the actual clauses too, since the reference erases contracts during MIR lowering.
export function checkABI(source) {
  assert.doesNotMatch(source, /\/\*/);
  const names = [];
  for (const [, name, parameters, post] of source.matchAll(
    /^#\[total\]\s+pub fn (\w+)\(([^)]*)\) -> u8\s+ensures\s*\{([^}]*)\}\s*\{/gm,
  )) {
    const [contract, arity] = functions[name];
    const args = parameters
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
      .map((p) => {
        assert.match(p, /^\w+: bool$/);
        return p.split(':')[0];
      });
    assert.equal(args.length, arity);
    assert.equal(
      post.trim().replace(/\s+/g, ' '),
      ['result', '≡', 'specs.' + contract, ...args].join(' '),
    );
    names.push(name);
  }
  assert.deepEqual(names, Object.keys(functions));
}

// Feed actual MIR bodies to RattleLanguage.Syntax, without reconstructing
// control flow from source, supplying decisions, or optimizing branches.
export function bind(bodies) {
  assert.deepEqual(
    bodies.map((b) => b.name),
    Object.keys(functions),
  );
  return (
    bodies
      .map(({ name, mir }) => {
        const [, arity] = functions[name];
        assert.ok(
          mir.includes(
            '; parameters = ' +
              'bool ∷ '.repeat(arity) +
              '[]; result = int u8;',
          ),
        );
        const body = mir.match(/; body = (.+)\}$/)[1];
        const qualified = body.replace(/\b[a-z]\w*\b/g, 'M.$&');
        const args = Array.from({ length: arity }, (_, i) => 'arg' + i);
        const env = args.reduce(
          (prev, a, i) => '(setCell ' + prev + ' ' + i + ' (flag ' + a + '))',
          '(λ _. vacant)',
        );
        return [
          'abbrev body_' + name + ' : M.Body',
          'body_' + name + ' = ' + qualified,
          'abbrev rt_' + name + ' : ' + 'Bool → '.repeat(arity) + 'ℕ',
          'rt_' +
            name +
            ' ' +
            args.join(' ') +
            ' = code (execBody body_' +
            name +
            ' ' +
            env +
            ')',
        ].join('\n');
      })
      .join('\n') + '\n'
  );
}
