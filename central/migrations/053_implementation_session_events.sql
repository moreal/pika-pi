CREATE INDEX pika_implementation_events_by_session
    ON pika_implementation_task_events (task_id, (event->'attempt'->>'sessionId'), cursor DESC)
    WHERE event->>'kind' = 'implementation_attempt';
