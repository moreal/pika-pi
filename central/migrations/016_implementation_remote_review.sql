CREATE TABLE pika_implementation_remote_reviews (
    task_id text PRIMARY KEY REFERENCES pika_implementation_tasks(id) ON DELETE CASCADE,
    review_id text NOT NULL UNIQUE REFERENCES pika_review_workflows(id)
);
