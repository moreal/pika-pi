CREATE INDEX pika_implementation_task_events_project_activity
    ON pika_implementation_task_events (task_id, cursor)
    WHERE (event->>'kind') IS NULL OR (event->>'kind') IN ('answer_accepted', 'cancellation_requested');
