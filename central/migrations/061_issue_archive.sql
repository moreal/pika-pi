ALTER TABLE pika_issues ADD COLUMN archived_at timestamptz;

CREATE OR REPLACE FUNCTION pika_record_issue_edit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO pika_issue_edits (project_id, issue_id, version, changes, created_at, author)
    VALUES (NEW.project_id, NEW.id, NEW.version, jsonb_strip_nulls(jsonb_build_object(
        'status', CASE WHEN OLD.status IS DISTINCT FROM NEW.status
            THEN jsonb_build_object('from', OLD.status, 'to', NEW.status) END,
        'priority', CASE WHEN OLD.priority IS DISTINCT FROM NEW.priority
            THEN jsonb_build_object('from', OLD.priority, 'to', NEW.priority) END,
        'title', CASE WHEN OLD.title IS DISTINCT FROM NEW.title THEN true END,
        'description', CASE WHEN OLD.description IS DISTINCT FROM NEW.description THEN true END,
        'criteria', CASE WHEN OLD.criteria IS DISTINCT FROM NEW.criteria THEN true END,
        'archived', CASE WHEN OLD.archived_at IS DISTINCT FROM NEW.archived_at
            THEN NEW.archived_at IS NOT NULL END
    )) || CASE WHEN OLD.due_date IS DISTINCT FROM NEW.due_date
        THEN jsonb_build_object('dueDate', jsonb_build_object('from', OLD.due_date, 'to', NEW.due_date))
        ELSE '{}'::jsonb END,
        NEW.updated_at, NULLIF(current_setting('pika.issue_actor', true), '')::jsonb);
    RETURN NEW;
END;
$$;

DROP TRIGGER pika_issue_edits_changed ON pika_issues;
CREATE TRIGGER pika_issue_edits_changed AFTER UPDATE ON pika_issues
FOR EACH ROW WHEN (
    (OLD.status, OLD.priority, OLD.title, OLD.description, OLD.criteria, OLD.due_date, OLD.archived_at)
    IS DISTINCT FROM (NEW.status, NEW.priority, NEW.title, NEW.description, NEW.criteria, NEW.due_date, NEW.archived_at)
)
EXECUTE FUNCTION pika_record_issue_edit();
