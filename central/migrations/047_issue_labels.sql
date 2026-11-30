CREATE TABLE pika_project_labels (
    project_id text NOT NULL REFERENCES pika_projects (id) ON DELETE CASCADE,
    id text NOT NULL DEFAULT gen_random_uuid()::text,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 48),
    PRIMARY KEY (project_id, id)
);

CREATE UNIQUE INDEX pika_project_labels_name ON pika_project_labels (project_id, lower(name));

CREATE TABLE pika_issue_labels (
    project_id text NOT NULL,
    issue_id text NOT NULL,
    label_id text NOT NULL,
    PRIMARY KEY (project_id, issue_id, label_id),
    FOREIGN KEY (project_id, issue_id) REFERENCES pika_issues (project_id, id) ON DELETE CASCADE,
    FOREIGN KEY (project_id, label_id) REFERENCES pika_project_labels (project_id, id) ON DELETE CASCADE
);

CREATE INDEX pika_issue_labels_by_label ON pika_issue_labels (project_id, label_id, issue_id);

CREATE FUNCTION pika_labels_for_issue(project text, issue text) RETURNS jsonb LANGUAGE sql STABLE AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', label.id, 'name', label.name)
        ORDER BY lower(label.name), label.id), '[]'::jsonb)
    FROM pika_issue_labels link
    JOIN pika_project_labels label ON (label.project_id, label.id) = (link.project_id, link.label_id)
    WHERE (link.project_id, link.issue_id) = (project, issue)
$$;
