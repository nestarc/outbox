# @nestarc/outbox verification

- Do not introduce or extend Rattle or AnTT in new work, including proofs,
  path generation, tests, CI, builds and releases. Use independent models
  and tests against the actual implementation.
- Preserve the O01 proofs, counterexamples, experiment sources, provenance
  and results. Original tool instructions are for historical reproduction.
- For O01-4 through O01-6 use the [frozen replay](verification/o01/frozen/README.md).
  Run `node --test verification/o01/model.test.mjs verification/o01/frozen/*.test.mjs`
  and `sh verification/o01/postgres/run.sh --frozen`. Keep the pinned inputs
  and expectations intact. Add new cases separately.
