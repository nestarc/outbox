# @nestarc/outbox verification

- Do not introduce or extend Rattle or AnTT in new work, including proofs,
  path generation, tests, CI, builds and releases. Use independent models
  and tests against the actual implementation.
- Preserve the O01 proofs, counterexamples, experiment sources, provenance
  and results. Original tool instructions are for historical reproduction.
- Keep `node --test` runnable before `npm ci`. Node also discovers files in
  `test/` and scripts named `test-*`. Keep Jest in `tests/`, npm checks in
  `scripts/check-*.js`, and historical tests in `*.historical.mjs`.
- For O01-4 through O01-6 use the [frozen replay](verification/o01/frozen/README.md).
  Run `node --test` and `sh verification/o01/postgres/run.sh --frozen`.
  The shell runner selects `*.integration.mjs` with disposable databases.
  Keep the pinned inputs and expectations intact. Add new cases separately.
- O01-7 through O01-10 are [complete](verification/o01/release/README.md).
  Keep the retention, workflow and progress JSONL and checksums separate
  from the original frozen corpus. The isolated consumer has its own lockfile.
  Use Node 24.23.0 for the four-package integration and local archive check.
