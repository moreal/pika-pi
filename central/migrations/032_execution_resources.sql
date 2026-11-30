CREATE TABLE pika_implementation_executor_resources (
    project TEXT NOT NULL,
    executor_id TEXT NOT NULL,
    cpu_percent BIGINT NOT NULL CHECK (cpu_percent BETWEEN 1 AND 9007199254740991),
    memory_bytes BIGINT NOT NULL CHECK (memory_bytes BETWEEN 1 AND 9007199254740991),
    max_processes BIGINT NOT NULL CHECK (max_processes BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (project, executor_id)
);

CREATE INDEX pika_implementation_active_executor_resources
    ON pika_implementation_tasks (project, executor_id) WHERE execution_slot;
