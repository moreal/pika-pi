CREATE TABLE pika_issue_templates (
    project_id text NOT NULL REFERENCES pika_projects(id),
    id text NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
    title text NOT NULL CHECK (octet_length(title) <= 512),
    description text NOT NULL CHECK (octet_length(description) <= 32768),
    criteria text NOT NULL CHECK (octet_length(criteria) <= 16384),
    status text NOT NULL CHECK (status IN ('backlog','todo','in_progress','done','canceled')),
    priority text NOT NULL CHECK (priority IN ('none','low','normal','high','urgent')),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    archived boolean NOT NULL DEFAULT false,
    last_change_archival boolean NOT NULL DEFAULT false,
    PRIMARY KEY (project_id, id)
);

CREATE UNIQUE INDEX pika_issue_template_names ON pika_issue_templates(project_id, lower(name));
CREATE INDEX pika_active_issue_templates ON pika_issue_templates(project_id, id) WHERE NOT archived;
