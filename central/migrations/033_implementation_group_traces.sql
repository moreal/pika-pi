ALTER TABLE pika_implementation_task_groups
    ADD COLUMN upstream_traceparent text,
    ADD COLUMN trace_pending boolean NOT NULL DEFAULT false;

CREATE INDEX pika_implementation_groups_trace_pending
    ON pika_implementation_task_groups(created_at, id) WHERE trace_pending;
