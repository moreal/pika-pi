CREATE TABLE pika_issue_follows (
    project_id text NOT NULL,
    issue_id text NOT NULL,
    account_key text NOT NULL,
    PRIMARY KEY (project_id, issue_id, account_key),
    FOREIGN KEY (project_id, issue_id) REFERENCES pika_issues (project_id, id) ON DELETE CASCADE
);

CREATE TABLE pika_workspace_notifications (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_key text NOT NULL,
    project_id text NOT NULL,
    issue_id text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('comment', 'edited', 'review', 'implementation')),
    task_id text,
    state text,
    actor_name text,
    created_at timestamptz NOT NULL,
    read_at timestamptz,
    FOREIGN KEY (project_id, issue_id) REFERENCES pika_issues (project_id, id) ON DELETE CASCADE
);

CREATE INDEX pika_notifications_account ON pika_workspace_notifications (account_key, id DESC);
CREATE INDEX pika_notifications_unread ON pika_workspace_notifications (account_key, id DESC) WHERE read_at IS NULL;

CREATE FUNCTION pika_notify_issue(
    project text, issue text, notification_kind text, occurred_at timestamptz,
    actor_key text, actor_display_name text, task text, task_state text
) RETURNS void LANGUAGE sql AS $$
    INSERT INTO pika_workspace_notifications (
        account_key, project_id, issue_id, kind, created_at, actor_name, task_id, state
    )
    SELECT f.account_key, f.project_id, f.issue_id, notification_kind, occurred_at, actor_display_name, task, task_state
    FROM pika_issue_follows f
    WHERE f.project_id=project AND f.issue_id=issue AND f.account_key IS DISTINCT FROM actor_key
    ORDER BY f.account_key
$$;

CREATE FUNCTION pika_notify_issue_discussion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pika_notify_issue(
        NEW.project_id, NEW.issue_id, TG_ARGV[0], NEW.created_at,
        NEW.author->>'accountKey', NEW.author->>'name', NULL, NULL
    );
    RETURN NEW;
END;
$$;

CREATE TRIGGER pika_issue_comment_notifications AFTER INSERT ON pika_issue_comments
FOR EACH ROW EXECUTE FUNCTION pika_notify_issue_discussion('comment');

CREATE TRIGGER pika_issue_edit_notifications AFTER INSERT ON pika_issue_edits
FOR EACH ROW EXECUTE FUNCTION pika_notify_issue_discussion('edited');

CREATE FUNCTION pika_notify_review_activity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pika_notify_issue(
        workflow.issue_project, workflow.issue_id, 'review', NEW.created_at, NULL, NULL, workflow.id, NEW.phase
    )
    FROM pika_review_workflows workflow
    WHERE workflow.id=NEW.workflow_id AND workflow.issue_id IS NOT NULL;
    RETURN NEW;
END;
$$;

CREATE TRIGGER pika_review_activity_notifications AFTER INSERT ON pika_review_task_events
FOR EACH ROW WHEN (NEW.phase IN ('waiting', 'completed', 'partial', 'failed', 'cancelled'))
EXECUTE FUNCTION pika_notify_review_activity();

CREATE FUNCTION pika_notify_implementation_activity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.event->>'state' IS DISTINCT FROM (
        SELECT event->>'state' FROM pika_implementation_task_events
        WHERE task_id=NEW.task_id AND cursor<NEW.cursor ORDER BY cursor DESC LIMIT 1
    ) THEN
        PERFORM pika_notify_issue(
            task.project, task.issue_id, 'implementation', NEW.created_at, NULL, NULL, task.id, NEW.event->>'state'
        )
        FROM pika_implementation_tasks task
        WHERE task.id=NEW.task_id AND task.issue_id IS NOT NULL;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER pika_implementation_activity_notifications AFTER INSERT ON pika_implementation_task_events
FOR EACH ROW WHEN ((NEW.event->>'state') IN ('waiting', 'succeeded', 'failed', 'cancelled'))
EXECUTE FUNCTION pika_notify_implementation_activity();
