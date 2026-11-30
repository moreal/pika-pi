ALTER TABLE pika_implementation_tasks ADD COLUMN execution_slot boolean NOT NULL DEFAULT false;
ALTER TABLE pika_implementation_tasks ADD COLUMN resume_token text NOT NULL
    DEFAULT (replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''));

UPDATE pika_implementation_tasks SET execution_slot = true
    WHERE dispatched AND state IN ('queued', 'running', 'waiting');

UPDATE pika_implementation_tasks
    SET local_request = jsonb_set(
        local_request, '{requestId}', to_jsonb('central-' || replace(gen_random_uuid()::text, '-', ''))
    )
    WHERE NOT dispatched AND state = 'queued' AND local_request->>'requestId' = 'central-' || trace_id;

CREATE INDEX pika_implementation_execution_slots ON pika_implementation_tasks(id)
    WHERE execution_slot;
