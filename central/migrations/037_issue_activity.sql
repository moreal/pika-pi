CREATE TABLE pika_issue_edits (
    project_id text NOT NULL,
    issue_id text NOT NULL,
    version bigint NOT NULL,
    changes jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (project_id, issue_id, version),
    FOREIGN KEY (project_id, issue_id) REFERENCES pika_issues (project_id, id) ON DELETE CASCADE
);

CREATE FUNCTION pika_record_issue_edit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO pika_issue_edits (project_id, issue_id, version, changes, created_at)
    VALUES (NEW.project_id, NEW.id, NEW.version, jsonb_strip_nulls(jsonb_build_object(
        'status', CASE WHEN OLD.status IS DISTINCT FROM NEW.status
            THEN jsonb_build_object('from', OLD.status, 'to', NEW.status) END,
        'priority', CASE WHEN OLD.priority IS DISTINCT FROM NEW.priority
            THEN jsonb_build_object('from', OLD.priority, 'to', NEW.priority) END,
        'title', CASE WHEN OLD.title IS DISTINCT FROM NEW.title THEN true END,
        'description', CASE WHEN OLD.description IS DISTINCT FROM NEW.description THEN true END,
        'criteria', CASE WHEN OLD.criteria IS DISTINCT FROM NEW.criteria THEN true END
    )), NEW.updated_at);
    RETURN NEW;
END;
$$;

CREATE TRIGGER pika_issue_edits_changed
AFTER UPDATE ON pika_issues
FOR EACH ROW
WHEN ((OLD.status, OLD.priority, OLD.title, OLD.description, OLD.criteria)
      IS DISTINCT FROM (NEW.status, NEW.priority, NEW.title, NEW.description, NEW.criteria))
EXECUTE FUNCTION pika_record_issue_edit();
