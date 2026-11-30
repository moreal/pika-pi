ALTER TABLE pika_implementation_tasks
    ADD COLUMN retry_of_task_id text REFERENCES pika_implementation_tasks(id),
    ADD COLUMN retry_root_task_id text REFERENCES pika_implementation_tasks(id),
    ADD CONSTRAINT pika_implementation_retry_lineage
        CHECK ((retry_of_task_id IS NULL) = (retry_root_task_id IS NULL));

CREATE INDEX pika_implementation_retries
    ON pika_implementation_tasks (retry_of_task_id, created_at DESC, id DESC)
    WHERE retry_of_task_id IS NOT NULL;

CREATE INDEX pika_implementation_retry_roots
    ON pika_implementation_tasks (retry_root_task_id, created_at DESC, id DESC)
    WHERE retry_root_task_id IS NOT NULL;

CREATE TABLE pika_implementation_retry_requests (
    requested_task_id text PRIMARY KEY,
    source_task_id text NOT NULL REFERENCES pika_implementation_tasks(id),
    retry_task_id text NOT NULL REFERENCES pika_implementation_tasks(id)
);

CREATE INDEX pika_implementation_retry_request_sources
    ON pika_implementation_retry_requests (source_task_id, retry_task_id);

CREATE FUNCTION pika_implementation_may_have_applied(task pika_implementation_tasks)
RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT
RETURN (task).state = 'succeeded'
    OR (task).observation->>'commitSha' IS NOT NULL
    OR (task).observation->>'applicationStartedAtMs' IS NOT NULL;

CREATE FUNCTION pika_implementation_can_retry(task pika_implementation_tasks)
RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT
RETURN (task).state = 'failed'
    AND (task).phase IN ('failed', 'error')
    AND (task).issue_id IS NOT NULL
    AND (task).group_id IS NULL
    AND NOT pika_implementation_may_have_applied(task);
