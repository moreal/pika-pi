CREATE TABLE pika_implementation_verification_artifacts (
    task_id text NOT NULL REFERENCES pika_implementation_tasks(id) ON DELETE CASCADE,
    sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 327680),
    check_record jsonb NOT NULL,
    policy_sha256 text NOT NULL CHECK (policy_sha256 ~ '^[a-f0-9]{64}$'),
    PRIMARY KEY (task_id, sha256)
);
