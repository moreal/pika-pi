CREATE TABLE pika_issue_relation_events (
    cursor bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('related', 'blocks')),
    source_project text NOT NULL,
    source_issue text NOT NULL,
    source_title text NOT NULL,
    target_project text NOT NULL,
    target_issue text NOT NULL,
    target_title text NOT NULL,
    added boolean NOT NULL,
    author jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX pika_issue_relation_events_source
    ON pika_issue_relation_events (source_project, source_issue, cursor);
CREATE INDEX pika_issue_relation_events_target
    ON pika_issue_relation_events (target_project, target_issue, cursor);
