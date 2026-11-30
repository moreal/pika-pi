CREATE TABLE IF NOT EXISTS pika_review_workflows (
    id text PRIMARY KEY,
    request jsonb NOT NULL,
    phase text NOT NULL DEFAULT 'planning'
        CHECK (phase IN ('planning', 'reviewing', 'synthesizing', 'cancelling',
                         'cancelled', 'completed', 'partial', 'failed')),
    findings jsonb,
    error text,
    checked_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS pika_review_workflows_pending ON pika_review_workflows (checked_at, id)
    WHERE phase IN ('planning', 'reviewing', 'synthesizing', 'cancelling');
