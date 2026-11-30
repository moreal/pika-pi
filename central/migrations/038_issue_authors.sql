ALTER TABLE pika_issues ADD COLUMN created_by jsonb;
ALTER TABLE pika_issue_comments ADD COLUMN author jsonb;
ALTER TABLE pika_issue_edits ADD COLUMN author jsonb;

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
        'criteria', CASE WHEN OLD.criteria IS DISTINCT FROM NEW.criteria THEN true END
    )), NEW.updated_at, NULLIF(current_setting('pika.issue_actor', true), '')::jsonb);
    RETURN NEW;
END;
$$;
