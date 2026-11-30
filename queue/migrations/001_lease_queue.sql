CREATE TABLE IF NOT EXISTS pika_queue_jobs (
    id text PRIMARY KEY CHECK (id <> ''),
    project text NOT NULL CHECK (project <> ''),
    profile text NOT NULL CHECK (profile <> ''),
    input jsonb NOT NULL,
    max_attempts integer NOT NULL CHECK (max_attempts > 0),
    generation integer NOT NULL DEFAULT 0 CHECK (generation BETWEEN 0 AND max_attempts),
    state text NOT NULL DEFAULT 'queued'
        CHECK (state IN ('queued', 'leased', 'succeeded', 'failed', 'cancelled')),
    submitted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS pika_queue_claim_order
    ON pika_queue_jobs (submitted_at, id) WHERE state = 'queued';

CREATE TABLE IF NOT EXISTS pika_queue_device_locks (
    id text PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS pika_queue_attempts (
    job_id text NOT NULL REFERENCES pika_queue_jobs (id),
    generation integer NOT NULL CHECK (generation > 0),
    device text NOT NULL CHECK (device <> ''),
    worker text NOT NULL CHECK (worker <> ''),
    state text NOT NULL DEFAULT 'leased'
        CHECK (state IN ('leased', 'expired', 'succeeded', 'failed', 'cancelled')),
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    finished_at timestamptz,
    result jsonb,
    PRIMARY KEY (job_id, generation)
);

CREATE INDEX IF NOT EXISTS pika_queue_device_slots
    ON pika_queue_attempts (device, expires_at) WHERE state = 'leased';
CREATE INDEX IF NOT EXISTS pika_queue_attempt_expiry
    ON pika_queue_attempts (expires_at) WHERE state = 'leased';

CREATE TABLE IF NOT EXISTS pika_queue_events (
    cursor bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    job_id text NOT NULL REFERENCES pika_queue_jobs (id),
    generation integer NOT NULL,
    kind text NOT NULL CHECK (kind IN ('queued', 'leased', 'expired', 'succeeded', 'failed', 'cancelled')),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS pika_queue_job_events ON pika_queue_events (job_id, cursor);
