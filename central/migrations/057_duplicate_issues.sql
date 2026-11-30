ALTER TABLE pika_issues
    ADD COLUMN duplicate_of_project_id text,
    ADD COLUMN duplicate_of_issue_id text,
    ADD COLUMN duplicate_previous_status text,
    ADD FOREIGN KEY (duplicate_of_project_id, duplicate_of_issue_id)
        REFERENCES pika_issues(project_id, id) MATCH FULL,
    ADD CONSTRAINT pika_issues_duplicate_status CHECK (
        (duplicate_of_issue_id IS NULL AND duplicate_previous_status IS NULL)
        OR (duplicate_of_issue_id IS NOT NULL
            AND (project_id, id) <> (duplicate_of_project_id, duplicate_of_issue_id)
            AND status = 'canceled'
            AND duplicate_previous_status IS NOT NULL
            AND duplicate_previous_status IN ('backlog', 'todo', 'in_progress', 'done', 'canceled'))
    );

CREATE INDEX pika_issues_duplicate_targets
    ON pika_issues (duplicate_of_project_id, duplicate_of_issue_id, project_id, id)
    WHERE duplicate_of_issue_id IS NOT NULL;

ALTER TABLE pika_issue_relation_events
    ADD COLUMN is_duplicate boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT pika_issue_relation_events_duplicate_kind
        CHECK (NOT is_duplicate OR kind = 'related');
