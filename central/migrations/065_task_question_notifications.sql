CREATE FUNCTION pika_notify_issue_question(project text, issue text, notification_kind text, task text)
RETURNS void LANGUAGE sql AS $$
    INSERT INTO pika_workspace_notifications (
        account_key, project_id, issue_id, kind, task_id, state, created_at
    )
    SELECT recipient.account_key, project, issue, notification_kind, task, 'needs_answer', statement_timestamp()
    FROM (
        SELECT f.account_key FROM pika_issue_follows f WHERE f.project_id=project AND f.issue_id=issue
        UNION
        SELECT a.account_key FROM pika_issue_assignments a WHERE a.project_id=project AND a.issue_id=issue
    ) recipient
    ORDER BY recipient.account_key
$$;

CREATE FUNCTION pika_notify_implementation_question() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pika_notify_issue_question(task.project, task.issue_id, 'implementation', task.id)
    FROM pika_implementation_tasks task
    WHERE task.id=NEW.task_id AND task.issue_id IS NOT NULL;
    RETURN NEW;
END;
$$;

CREATE TRIGGER pika_implementation_question_notifications AFTER INSERT ON pika_implementation_task_questions
FOR EACH ROW EXECUTE FUNCTION pika_notify_implementation_question();

CREATE FUNCTION pika_notify_review_question() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pika_notify_issue_question(workflow.issue_project, workflow.issue_id, 'review', workflow.id)
    FROM pika_review_workflows workflow
    WHERE workflow.id=NEW.workflow_id AND workflow.issue_id IS NOT NULL;
    RETURN NEW;
END;
$$;

CREATE TRIGGER pika_review_question_notifications AFTER INSERT ON pika_review_questions
FOR EACH ROW EXECUTE FUNCTION pika_notify_review_question();

CREATE OR REPLACE FUNCTION pika_notify_review_activity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pika_notify_issue(
        workflow.issue_project, workflow.issue_id, 'review', NEW.created_at, NULL, NULL, workflow.id, NEW.phase
    )
    FROM pika_review_workflows workflow
    WHERE workflow.id=NEW.workflow_id AND workflow.issue_id IS NOT NULL
      AND NOT (NEW.phase='waiting' AND EXISTS (
          SELECT 1 FROM pika_review_questions question
          WHERE question.workflow_id=workflow.id AND question.round=workflow.plan_round+1 AND question.answer IS NULL
      ));
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION pika_notify_implementation_activity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.event->>'state' IS DISTINCT FROM (
        SELECT event->>'state' FROM pika_implementation_task_events
        WHERE task_id=NEW.task_id AND cursor<NEW.cursor ORDER BY cursor DESC LIMIT 1
    ) THEN
        PERFORM pika_notify_issue(
            task.project, task.issue_id, 'implementation', NEW.created_at, NULL, NULL, task.id, NEW.event->>'state'
        )
        FROM pika_implementation_tasks task
        WHERE task.id=NEW.task_id AND task.issue_id IS NOT NULL
          AND NOT (NEW.event->>'state'='waiting' AND EXISTS (
              SELECT 1 FROM pika_implementation_task_questions question
              WHERE question.task_id=task.id AND NOT EXISTS (
                  SELECT 1 FROM pika_implementation_task_answers answer
                  WHERE answer.task_id=question.task_id AND answer.question_id=question.question_id
              )
          ));
    END IF;
    RETURN NEW;
END;
$$;
