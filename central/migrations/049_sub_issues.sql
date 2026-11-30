ALTER TABLE pika_issues ADD COLUMN parent_issue_id text;

ALTER TABLE pika_issues
    ADD CONSTRAINT pika_issues_parent FOREIGN KEY (project_id, parent_issue_id)
        REFERENCES pika_issues (project_id, id) ON DELETE SET NULL (parent_issue_id),
    ADD CONSTRAINT pika_issues_not_own_parent CHECK (parent_issue_id <> id);

CREATE INDEX pika_issues_by_parent ON pika_issues (project_id, parent_issue_id, id)
    WHERE parent_issue_id IS NOT NULL;
