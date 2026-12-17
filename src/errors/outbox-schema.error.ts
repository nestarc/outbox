export const OUTBOX_SCHEMA_MISMATCH = 'OUTBOX_SCHEMA_MISMATCH' as const;
export const MISSING_ID_PRIMARY_KEY = 'constraint:PRIMARY KEY (id)';

export class OutboxSchemaError extends Error {
  readonly name = 'OutboxSchemaError';
  readonly code = OUTBOX_SCHEMA_MISMATCH;

  constructor(
    readonly requiredVersion: string,
    readonly actualVersion: string,
    readonly missing: readonly string[],
  ) {
    const action =
      actualVersion === 'missing'
        ? 'apply src/sql/create-outbox-table.sql'
        : missing.includes(MISSING_ID_PRIMARY_KEY)
          ? 'check for duplicate IDs and restore PRIMARY KEY (id)'
          : 'apply src/sql/upgrade-to-current.sql';
    super(
      `Outbox schema ${actualVersion} is incompatible with required ${requiredVersion}; ` +
        `${action} (missing: ${missing.join(', ')})`,
    );
  }
}
