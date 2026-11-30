ALTER TABLE pika_workspace_notifications ADD COLUMN question_id text;

CREATE FUNCTION pika_notify_issue_question(project text, issue text, notification_kind text, task text, question text)
RETURNS void LANGUAGE sql AS $$
    INSERT INTO pika_workspace_notifications (
        account_key, project_id, issue_id, kind, task_id, state, created_at, question_id
    )
    SELECT recipient.account_key, project, issue, notification_kind, task, 'needs_answer', statement_timestamp(), question
    FROM (
        SELECT f.account_key FROM pika_issue_follows f WHERE f.project_id=project AND f.issue_id=issue
        UNION
        SELECT a.account_key FROM pika_issue_assignments a WHERE a.project_id=project AND a.issue_id=issue
    ) recipient
    ORDER BY recipient.account_key
$$;

CREATE OR REPLACE FUNCTION pika_notify_implementation_question() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pika_notify_issue_question(task.project, task.issue_id, 'implementation', task.id, NEW.question_id)
    FROM pika_implementation_tasks task
    WHERE task.id=NEW.task_id AND task.issue_id IS NOT NULL;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION pika_notify_review_question() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pika_notify_issue_question(workflow.issue_project, workflow.issue_id, 'review', workflow.id, 'question-' || NEW.round)
    FROM pika_review_workflows workflow
    WHERE workflow.id=NEW.workflow_id AND workflow.issue_id IS NOT NULL;
    RETURN NEW;
END;
$$;

DROP FUNCTION pika_notify_issue_question(text, text, text, text);
