ALTER TABLE pika_review_workflows
    ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT clock_timestamp();

CREATE INDEX IF NOT EXISTS pika_review_workflows_issue
    ON pika_review_workflows ((request->>'project'), (request->>'issueId'), created_at DESC, id DESC);
