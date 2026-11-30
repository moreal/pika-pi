ALTER TABLE pika_queue_attempts
    ADD COLUMN reserved_cpu_percent bigint,
    ADD COLUMN reserved_memory_bytes bigint,
    ADD COLUMN reserved_max_processes bigint,
    ADD CONSTRAINT pika_queue_attempts_resources CHECK (
        (reserved_cpu_percent IS NULL AND reserved_memory_bytes IS NULL AND reserved_max_processes IS NULL)
        OR (reserved_cpu_percent IS NOT NULL AND reserved_cpu_percent BETWEEN 1 AND 9007199254740991
            AND reserved_memory_bytes IS NOT NULL AND reserved_memory_bytes BETWEEN 1 AND 9007199254740991
            AND reserved_max_processes IS NOT NULL AND reserved_max_processes BETWEEN 1 AND 9007199254740991)
    );

CREATE INDEX pika_queue_occupied_resources
    ON pika_queue_attempts (state)
    INCLUDE (reserved_cpu_percent, reserved_memory_bytes, reserved_max_processes)
    WHERE state = 'leased'
       OR (state IN ('expired', 'cancelled') AND cleanup_confirmed_at IS NULL);
