CREATE TABLE pika_model_checkpoints (
    job_id text NOT NULL,
    project text NOT NULL,
    profile text NOT NULL,
    request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
    model_request_id text NOT NULL,
    generation integer NOT NULL CHECK (generation > 0),
    content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 524288),
    expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + INTERVAL '24 hours'),
    PRIMARY KEY (job_id, request_sha256),
    UNIQUE (project, model_request_id),
    FOREIGN KEY (project, model_request_id) REFERENCES pika_model_requests (project, id)
);

CREATE INDEX pika_model_checkpoints_expiration ON pika_model_checkpoints (expires_at);
