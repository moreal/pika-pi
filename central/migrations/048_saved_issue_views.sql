CREATE TABLE pika_saved_issue_views (
    project_id text NOT NULL REFERENCES pika_projects(id) ON DELETE CASCADE,
    account_key text NOT NULL,
    id text NOT NULL DEFAULT gen_random_uuid()::text,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
    mode text NOT NULL CHECK (mode IN ('list', 'board')),
    filters jsonb NOT NULL CHECK (jsonb_typeof(filters) = 'object'),
    PRIMARY KEY (project_id, account_key, id)
);

CREATE UNIQUE INDEX pika_saved_issue_views_name
    ON pika_saved_issue_views(project_id, account_key, lower(name));
