DROP TRIGGER pika_predecessor_closed_notifications ON pika_issue_edits;

CREATE OR REPLACE FUNCTION pika_notify_closed_predecessor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pika_notify_issue_unblocked(
        r.target_project, r.target_issue, max(changed.updated_at),
        NULLIF(current_setting('pika.issue_actor', true), '')::jsonb
    )
    FROM updated_issues changed
    JOIN previous_issues previous USING (project_id, id)
    JOIN pika_issue_relations r ON (r.source_project, r.source_issue) = (changed.project_id, changed.id)
    WHERE r.kind = 'blocks' AND previous.status NOT IN ('done', 'canceled')
      AND changed.status IN ('done', 'canceled')
    GROUP BY r.target_project, r.target_issue
    ORDER BY r.target_project, r.target_issue;
    RETURN NULL;
END;
$$;

CREATE TRIGGER pika_predecessor_closed_notifications AFTER UPDATE ON pika_issues
REFERENCING OLD TABLE AS previous_issues NEW TABLE AS updated_issues
FOR EACH STATEMENT EXECUTE FUNCTION pika_notify_closed_predecessor();
