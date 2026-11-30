CREATE FUNCTION pika_issue_open_blocker_count(project text, issue text, issue_status text)
RETURNS bigint LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN issue_status IN ('done', 'canceled') THEN 0 ELSE (
        SELECT count(*)
        FROM pika_issue_relations r
        JOIN pika_issues predecessor ON (predecessor.project_id, predecessor.id) = (r.source_project, r.source_issue)
        WHERE r.kind = 'blocks' AND r.target_project = project AND r.target_issue = issue
          AND predecessor.status NOT IN ('done', 'canceled')
    ) END
$$;

CREATE OR REPLACE FUNCTION pika_notify_issue_unblocked(project text, issue text, occurred_at timestamptz, actor jsonb)
RETURNS void LANGUAGE sql AS $$
    INSERT INTO pika_workspace_notifications (account_key, project_id, issue_id, kind, created_at, actor_name)
    SELECT recipient.account_key, project, issue, 'unblocked', occurred_at, actor->>'name'
    FROM (
        SELECT account_key FROM pika_issue_follows WHERE project_id = project AND issue_id = issue
        UNION
        SELECT account_key FROM pika_issue_assignments WHERE project_id = project AND issue_id = issue
    ) recipient
    WHERE recipient.account_key IS DISTINCT FROM (actor->>'accountKey')
      AND EXISTS (
          SELECT 1 FROM pika_issues i
          WHERE i.project_id = project AND i.id = issue AND i.status NOT IN ('done', 'canceled')
            AND pika_issue_open_blocker_count(i.project_id, i.id, i.status) = 0
      )
    ORDER BY recipient.account_key
$$;
