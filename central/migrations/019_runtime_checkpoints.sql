CREATE TABLE pika_runtime_checkpoints (
    job_id text PRIMARY KEY,
    project text NOT NULL,
    profile text NOT NULL,
    generation integer NOT NULL CHECK (generation > 0),
    sequence bigint NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
    format text NOT NULL,
    sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 524288),
    expires_at timestamptz NOT NULL
);

CREATE INDEX pika_runtime_checkpoints_expiration ON pika_runtime_checkpoints (expires_at);
