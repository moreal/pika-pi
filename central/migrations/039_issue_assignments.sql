CREATE TABLE pika_issue_assignments (
    project_id text NOT NULL,
    issue_id text NOT NULL,
    account_key text NOT NULL,
    assignee_name text NOT NULL,
    PRIMARY KEY (project_id, issue_id),
    FOREIGN KEY (project_id, issue_id) REFERENCES pika_issues (project_id, id) ON DELETE CASCADE
);

CREATE INDEX pika_issue_assignments_account ON pika_issue_assignments (account_key, project_id, issue_id);

CREATE TABLE pika_issue_assignment_events (
    cursor bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project_id text NOT NULL,
    issue_id text NOT NULL,
    assigned boolean NOT NULL,
    assignee_name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (project_id, issue_id) REFERENCES pika_issues (project_id, id) ON DELETE CASCADE
);

CREATE INDEX pika_issue_assignment_events_issue ON pika_issue_assignment_events (project_id, issue_id, cursor);
