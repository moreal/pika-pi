ALTER TABLE pika_implementation_tasks
    ADD COLUMN trace_id text,
    ADD COLUMN upstream_traceparent text;

UPDATE pika_implementation_tasks
    SET trace_id = substr(local_request->>'requestId', 9);

ALTER TABLE pika_implementation_tasks ALTER COLUMN trace_id SET NOT NULL;
