-- Optional. Run once as the schema owner on the current outbox table.
-- Use a search_path containing only the intended application schema.
BEGIN;

-- No default or backfill: historical failures have no trustworthy attempt ID.
ALTER TABLE outbox_events ADD COLUMN failure_token uuid;

CREATE FUNCTION nestarc_outbox_failure_token_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.status <> 'FAILED' THEN
    NEW.failure_token := NULL;
  ELSIF TG_OP = 'INSERT' OR OLD.status <> 'FAILED' OR OLD.failure_token IS NOT NULL THEN
    -- Any edit of a tokenized failure also invalidates the reviewed snapshot.
    NEW.failure_token := gen_random_uuid();
  ELSE
    -- Editing a historical FAILED row cannot authorize a delegated retry.
    NEW.failure_token := NULL;
  END IF;
  RETURN NEW;
END;
$$;

-- Applies to every writer, including workers that predate this migration.
CREATE TRIGGER nestarc_outbox_failure_token_v1
BEFORE INSERT OR UPDATE ON outbox_events
FOR EACH ROW EXECUTE FUNCTION nestarc_outbox_failure_token_v1();

ALTER TABLE outbox_events ADD CONSTRAINT chk_outbox_failure_token
  CHECK (status = 'FAILED' OR failure_token IS NULL) NOT VALID;

COMMIT;
