-- Drain conditional retries first. Removing tokens invalidates all outstanding plans.
BEGIN;
DROP TRIGGER nestarc_outbox_failure_token_v1 ON outbox_events;
DROP FUNCTION nestarc_outbox_failure_token_v1();
ALTER TABLE outbox_events DROP CONSTRAINT chk_outbox_failure_token, DROP COLUMN failure_token;
COMMIT;
