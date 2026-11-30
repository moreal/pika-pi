CREATE TABLE pika_workspace_members (
    account_key text PRIMARY KEY,
    id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    display_name text NOT NULL,
    handle text
);

INSERT INTO pika_workspace_members (account_key, display_name)
SELECT DISTINCT ON (account_key) account_key,
    CASE WHEN strpos(assignee_name, '@') = 0 THEN assignee_name ELSE 'Workspace member' END
FROM pika_issue_assignments
ORDER BY account_key, project_id, issue_id;

ALTER TABLE pika_issues ADD COLUMN assignment_version bigint NOT NULL DEFAULT 0;
ALTER TABLE pika_issue_assignment_events ADD COLUMN actor jsonb;

ALTER TABLE pika_workspace_notifications
    DROP CONSTRAINT pika_workspace_notifications_kind_check,
    ADD CONSTRAINT pika_workspace_notifications_kind_check
        CHECK (kind IN ('comment', 'edited', 'review', 'implementation', 'unblocked', 'assignment'));
