CREATE TABLE pika_review_sessions (
    workflow_id text NOT NULL REFERENCES pika_review_workflows(id) ON DELETE CASCADE,
    job_id text NOT NULL,
    generation int NOT NULL CHECK (generation > 0),
    session_id text NOT NULL,
    sha256 text NOT NULL,
    body bytea NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 524288),
    PRIMARY KEY (job_id, generation)
);

CREATE INDEX pika_review_sessions_workflow ON pika_review_sessions (workflow_id);

ALTER TABLE pika_review_workflows
    ADD COLUMN lead_session_job text,
    ADD COLUMN lead_session_generation int,
    ADD CHECK ((lead_session_job IS NULL) = (lead_session_generation IS NULL));
