CREATE TABLE pika_review_dispatches (
    workflow_id text NOT NULL REFERENCES pika_review_workflows(id) ON DELETE CASCADE,
    job_id text PRIMARY KEY,
    job jsonb NOT NULL CHECK (job->>'id' IS NOT DISTINCT FROM job_id),
    retry_at timestamptz NOT NULL DEFAULT '-infinity',
    position bigint GENERATED ALWAYS AS IDENTITY
);

CREATE UNIQUE INDEX pika_review_dispatches_workflow_order
    ON pika_review_dispatches (workflow_id, position);
