CREATE TABLE pika_implementation_executor_model_checks (
    project text PRIMARY KEY REFERENCES pika_projects(id) ON DELETE CASCADE,
    executor_id text NOT NULL,
    credential_digest bytea NOT NULL CHECK (octet_length(credential_digest) = 32),
    outcome text NOT NULL CHECK (outcome IN ('passed', 'failed')),
    checked_at timestamptz NOT NULL
);
