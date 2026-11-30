CREATE TABLE IF NOT EXISTS pika_device_registry (
    id text PRIMARY KEY,
    enrollment_digest bytea NOT NULL CHECK (octet_length(enrollment_digest) = 32),
    credential_digest bytea CHECK (octet_length(credential_digest) = 32),
    projects text[] NOT NULL CHECK (cardinality(projects) > 0),
    profiles text[] NOT NULL CHECK (cardinality(profiles) > 0),
    capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 256),
    revoked_at timestamptz
);

CREATE TABLE IF NOT EXISTS pika_device_issued_tokens (
    digest bytea PRIMARY KEY CHECK (octet_length(digest) = 32),
    device text NOT NULL REFERENCES pika_device_registry(id)
);
