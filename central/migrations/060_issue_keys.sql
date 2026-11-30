ALTER TABLE pika_issues ADD COLUMN issue_number bigint;
ALTER TABLE pika_projects ADD COLUMN issue_count bigint NOT NULL DEFAULT 0;

WITH numbered AS (
    SELECT project_id, id, row_number() OVER (PARTITION BY project_id ORDER BY created_at, id) AS number
    FROM pika_issues
)
UPDATE pika_issues i SET issue_number=n.number
FROM numbered n WHERE (i.project_id,i.id)=(n.project_id,n.id);

UPDATE pika_projects p SET issue_count=numbered.last_number
FROM (SELECT project_id, max(issue_number) AS last_number FROM pika_issues GROUP BY project_id) numbered
WHERE p.id=numbered.project_id;

ALTER TABLE pika_issues
    ALTER COLUMN issue_number SET NOT NULL,
    ADD CONSTRAINT pika_issues_project_number UNIQUE (project_id, issue_number),
    ADD COLUMN issue_key text GENERATED ALWAYS AS (project_id || '-' || issue_number::text) STORED;

CREATE INDEX pika_issues_search_key ON pika_issues (lower(issue_key));

CREATE FUNCTION pika_allocate_issue_number() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM 1 FROM pika_projects WHERE id=NEW.project_id FOR NO KEY UPDATE;
    SELECT issue_number INTO NEW.issue_number
    FROM pika_issues WHERE project_id=NEW.project_id AND id=NEW.id;

    IF NEW.issue_number IS NULL THEN
        UPDATE pika_projects SET issue_count=issue_count+1 WHERE id=NEW.project_id
        RETURNING issue_count INTO NEW.issue_number;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER pika_allocate_issue_number BEFORE INSERT ON pika_issues
FOR EACH ROW EXECUTE FUNCTION pika_allocate_issue_number();
