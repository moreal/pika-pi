CREATE TABLE pika_review_task_events (
    cursor bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    workflow_id text NOT NULL REFERENCES pika_review_workflows(id) ON DELETE CASCADE,
    phase text NOT NULL,
    created_at timestamptz NOT NULL
);

CREATE INDEX pika_review_task_events_order ON pika_review_task_events (workflow_id, cursor);

CREATE FUNCTION pika_record_review_task_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO pika_review_task_events (workflow_id, phase, created_at)
        VALUES (NEW.id, NEW.phase, NEW.created_at);
    ELSIF NEW.phase IS DISTINCT FROM OLD.phase THEN
        INSERT INTO pika_review_task_events (workflow_id, phase, created_at)
        VALUES (NEW.id, NEW.phase, clock_timestamp());
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER pika_review_task_events_phase
AFTER INSERT OR UPDATE OF phase ON pika_review_workflows
FOR EACH ROW EXECUTE FUNCTION pika_record_review_task_event();

INSERT INTO pika_review_task_events (workflow_id, phase, created_at)
SELECT id, phase, CASE WHEN phase = 'planning' THEN created_at ELSE greatest(checked_at, created_at) END
FROM pika_review_workflows ORDER BY created_at, id;
