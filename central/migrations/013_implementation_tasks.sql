CREATE TABLE pika_implementation_executor_bindings (
    project text NOT NULL REFERENCES pika_projects(id),
    executor_id text NOT NULL,
    instance_id text NOT NULL,
    PRIMARY KEY (project, executor_id)
);

CREATE TABLE pika_implementation_tasks (
    id text PRIMARY KEY,
    project text NOT NULL REFERENCES pika_projects(id),
    issue_id text,
    executor_id text NOT NULL,
    request jsonb NOT NULL,
    local_request jsonb NOT NULL,
    issue_requirements jsonb,
    phase text NOT NULL DEFAULT 'queued',
    state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','waiting','succeeded','failed','cancelled')),
    observation jsonb NOT NULL DEFAULT '{}',
    local_cursor bigint NOT NULL DEFAULT 0 CHECK (local_cursor >= 0),
    action jsonb,
    cancel_requested boolean NOT NULL DEFAULT false,
    dispatched boolean NOT NULL DEFAULT false,
    last_polled_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (project, issue_id) REFERENCES pika_issues(project_id, id)
);

CREATE INDEX pika_implementation_dispatch ON pika_implementation_tasks(project, executor_id, last_polled_at, created_at, id)
    WHERE state IN ('queued','running','waiting');

CREATE INDEX pika_implementation_listing ON pika_implementation_tasks(project, issue_id, created_at DESC, id DESC);

CREATE TABLE pika_implementation_task_events (
    cursor bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    task_id text NOT NULL REFERENCES pika_implementation_tasks(id) ON DELETE CASCADE,
    event jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX pika_implementation_task_events_order ON pika_implementation_task_events(task_id, cursor);

CREATE TABLE pika_implementation_task_answers (
    task_id text NOT NULL REFERENCES pika_implementation_tasks(id) ON DELETE CASCADE,
    question_id text NOT NULL,
    answer text NOT NULL,
    PRIMARY KEY (task_id, question_id)
);
