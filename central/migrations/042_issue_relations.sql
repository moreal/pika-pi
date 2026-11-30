CREATE TABLE pika_issue_relations (
    kind text NOT NULL CHECK (kind IN ('related', 'blocks')),
    source_project text NOT NULL,
    source_issue text NOT NULL,
    target_project text NOT NULL,
    target_issue text NOT NULL,
    PRIMARY KEY (source_project, source_issue, kind, target_project, target_issue),
    FOREIGN KEY (source_project, source_issue) REFERENCES pika_issues (project_id, id) ON DELETE CASCADE,
    FOREIGN KEY (target_project, target_issue) REFERENCES pika_issues (project_id, id) ON DELETE CASCADE,
    CHECK ((source_project, source_issue) <> (target_project, target_issue)),
    CHECK (kind <> 'related' OR
        (source_project COLLATE "C", source_issue COLLATE "C") <
        (target_project COLLATE "C", target_issue COLLATE "C"))
);

CREATE INDEX pika_issue_relations_target
    ON pika_issue_relations (target_project, target_issue, kind, source_project, source_issue);
