ALTER TABLE pika_implementation_tasks
    ADD COLUMN follow_up_task_id text REFERENCES pika_implementation_tasks(id);

CREATE INDEX pika_implementation_follow_ups
    ON pika_implementation_tasks (follow_up_task_id, created_at DESC, id DESC)
    WHERE follow_up_task_id IS NOT NULL;
