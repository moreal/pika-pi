CREATE FUNCTION pika_notify_issue_task_updates(project text, issue text)
RETURNS void LANGUAGE sql AS $$
    SELECT pg_notify('pika_issue_task_updates', json_build_array(project, issue)::text)
    WHERE issue IS NOT NULL;
$$;

CREATE FUNCTION pika_implementation_issue_task_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' OR (OLD.phase, OLD.state, OLD.cancel_requested)
                           IS DISTINCT FROM (NEW.phase, NEW.state, NEW.cancel_requested) THEN
        PERFORM pika_notify_issue_task_updates(NEW.project, NEW.issue_id);
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER pika_implementation_issue_task_update_after
AFTER INSERT OR UPDATE OF phase, state, cancel_requested ON pika_implementation_tasks
FOR EACH ROW EXECUTE FUNCTION pika_implementation_issue_task_update();

CREATE FUNCTION pika_review_issue_task_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' OR OLD.phase IS DISTINCT FROM NEW.phase THEN
        PERFORM pika_notify_issue_task_updates(NEW.request->>'project', NEW.request->>'issueId');
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER pika_review_issue_task_update_after
AFTER INSERT OR UPDATE OF phase ON pika_review_workflows
FOR EACH ROW EXECUTE FUNCTION pika_review_issue_task_update();
