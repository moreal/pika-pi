ALTER TABLE pika_queue_jobs
    ADD COLUMN blocked_attempts integer NOT NULL DEFAULT 0,
    DROP CONSTRAINT pika_queue_jobs_check,
    DROP CONSTRAINT pika_queue_jobs_state_check,
    ADD CONSTRAINT pika_queue_jobs_attempt_limit_check
        CHECK (blocked_attempts BETWEEN 0 AND generation
               AND generation - blocked_attempts <= max_attempts),
    ADD CONSTRAINT pika_queue_jobs_state_check
        CHECK (state IN ('queued', 'leased', 'blocked', 'succeeded', 'failed', 'cancelled'));

ALTER TABLE pika_queue_attempts
    DROP CONSTRAINT pika_queue_attempts_state_check,
    ADD CONSTRAINT pika_queue_attempts_state_check
        CHECK (state IN ('leased', 'blocked', 'expired', 'succeeded', 'failed', 'cancelled'));

ALTER TABLE pika_queue_events
    DROP CONSTRAINT pika_queue_events_kind_check,
    ADD CONSTRAINT pika_queue_events_kind_check
        CHECK (kind IN ('queued', 'leased', 'blocked', 'expired', 'succeeded', 'failed', 'cancelled'));

CREATE INDEX pika_queue_blocked_jobs
    ON pika_queue_jobs (id) WHERE state = 'blocked';
