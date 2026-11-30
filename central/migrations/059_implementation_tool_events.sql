CREATE INDEX pika_implementation_tool_events_by_session
    ON pika_implementation_task_events (task_id, (event->>'sessionId'), cursor)
    WHERE event->>'kind' = 'implementation_tool';
