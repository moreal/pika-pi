CREATE TABLE pika_implementation_executor_issued_tokens (
    digest bytea PRIMARY KEY CHECK (octet_length(digest) = 32)
);

CREATE TABLE pika_implementation_executor_grants (
    project text PRIMARY KEY REFERENCES pika_projects(id),
    executor_id text NOT NULL,
    credential_digest bytea NOT NULL UNIQUE REFERENCES pika_implementation_executor_issued_tokens(digest),
    version integer NOT NULL DEFAULT 1 CHECK (version > 0)
);
