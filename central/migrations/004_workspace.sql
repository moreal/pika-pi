CREATE TABLE IF NOT EXISTS pika_projects (
    id text PRIMARY KEY,
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS pika_issues (
    project_id text NOT NULL REFERENCES pika_projects(id),
    id text NOT NULL,
    title text NOT NULL,
    description text NOT NULL,
    criteria text NOT NULL,
    version bigint NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (project_id, id)
);

CREATE TABLE IF NOT EXISTS pika_issue_comments (
    cursor bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project_id text NOT NULL,
    issue_id text NOT NULL,
    id text NOT NULL,
    body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (project_id, issue_id) REFERENCES pika_issues(project_id, id),
    UNIQUE (project_id, issue_id, id)
);

CREATE INDEX IF NOT EXISTS pika_issue_comments_order
    ON pika_issue_comments (project_id, issue_id, cursor);

ALTER TABLE pika_review_workflows
    ADD COLUMN IF NOT EXISTS issue_project text GENERATED ALWAYS AS
        (CASE WHEN request->>'issueId' IS NOT NULL THEN request->>'project' END) STORED,
    ADD COLUMN IF NOT EXISTS issue_id text GENERATED ALWAYS AS (request->>'issueId') STORED;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
        WHERE conname = 'pika_review_issue_fk' AND conrelid = 'pika_review_workflows'::regclass) THEN
        ALTER TABLE pika_review_workflows ADD CONSTRAINT pika_review_issue_fk
            FOREIGN KEY (issue_project, issue_id) REFERENCES pika_issues(project_id, id) NOT VALID;
    END IF;
END
$$;
