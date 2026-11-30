ALTER TABLE pika_review_workflows ADD COLUMN wake_round smallint NOT NULL DEFAULT 0 CHECK (wake_round BETWEEN 0 AND 16);

CREATE TABLE pika_review_wake_events (
    workflow_id text NOT NULL REFERENCES pika_review_workflows(id) ON DELETE CASCADE,
    cursor bigint GENERATED ALWAYS AS IDENTITY,
    source text NOT NULL,
    occurred_at timestamptz NOT NULL,
    event jsonb NOT NULL,
    PRIMARY KEY (workflow_id, cursor),
    UNIQUE (workflow_id, source)
);

CREATE TABLE pika_review_waits (
    workflow_id text NOT NULL REFERENCES pika_review_workflows(id) ON DELETE CASCADE,
    round smallint NOT NULL CHECK (round BETWEEN 1 AND 16),
    after_cursor bigint NOT NULL CHECK (after_cursor >= 0),
    slot text,
    due_at timestamptz,
    event_cursor bigint,
    handled boolean NOT NULL DEFAULT false,
    PRIMARY KEY (workflow_id, round),
    FOREIGN KEY (workflow_id, event_cursor) REFERENCES pika_review_wake_events(workflow_id, cursor) DEFERRABLE INITIALLY DEFERRED,
    CHECK (slot IS NOT NULL OR due_at IS NOT NULL),
    CHECK (event_cursor IS NULL OR event_cursor > after_cursor),
    CHECK (NOT handled OR event_cursor IS NOT NULL)
);
