CREATE FUNCTION pika_implementation_question_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pika_notify_issue_task_updates(task.project, task.issue_id)
    FROM pika_implementation_tasks task WHERE task.id=NEW.task_id;
    RETURN NEW;
END;
$$;

CREATE TRIGGER pika_implementation_question_update_after
AFTER INSERT ON pika_implementation_task_questions
FOR EACH ROW EXECUTE FUNCTION pika_implementation_question_update();

CREATE TRIGGER pika_implementation_answer_update_after
AFTER INSERT ON pika_implementation_task_answers
FOR EACH ROW EXECUTE FUNCTION pika_implementation_question_update();
