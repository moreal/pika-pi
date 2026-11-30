ALTER TABLE pika_workspace_notifications
    DROP CONSTRAINT pika_workspace_notifications_kind_check,
    ADD CONSTRAINT pika_workspace_notifications_kind_check
        CHECK (kind IN ('comment', 'edited', 'review', 'implementation', 'unblocked'));

CREATE FUNCTION pika_notify_issue_unblocked(project text, issue text, occurred_at timestamptz, actor jsonb)
RETURNS void LANGUAGE sql AS $$
    INSERT INTO pika_workspace_notifications (account_key, project_id, issue_id, kind, created_at, actor_name)
    SELECT recipient.account_key, project, issue, 'unblocked', occurred_at, actor->>'name'
    FROM (
        SELECT account_key FROM pika_issue_follows WHERE project_id = project AND issue_id = issue
        UNION
        SELECT account_key FROM pika_issue_assignments WHERE project_id = project AND issue_id = issue
    ) recipient
    WHERE recipient.account_key IS DISTINCT FROM (actor->>'accountKey')
      AND EXISTS (SELECT 1 FROM pika_issues WHERE project_id = project AND id = issue AND status NOT IN ('done', 'canceled'))
      AND NOT EXISTS (
          SELECT 1 FROM pika_issue_relations r
          JOIN pika_issues predecessor ON (predecessor.project_id, predecessor.id) = (r.source_project, r.source_issue)
          WHERE r.kind = 'blocks' AND r.target_project = project AND r.target_issue = issue
            AND predecessor.status NOT IN ('done', 'canceled')
      )
    ORDER BY recipient.account_key
$$;

CREATE FUNCTION pika_notify_closed_predecessor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pika_notify_issue_unblocked(r.target_project, r.target_issue, NEW.created_at, NEW.author)
    FROM pika_issue_relations r
    WHERE r.kind = 'blocks' AND r.source_project = NEW.project_id AND r.source_issue = NEW.issue_id
    ORDER BY r.target_project, r.target_issue;
    RETURN NEW;
END;
$$;

CREATE TRIGGER pika_predecessor_closed_notifications AFTER INSERT ON pika_issue_edits
FOR EACH ROW WHEN (
    (NEW.changes->'status'->>'from') NOT IN ('done', 'canceled')
    AND (NEW.changes->'status'->>'to') IN ('done', 'canceled')
)
EXECUTE FUNCTION pika_notify_closed_predecessor();

CREATE FUNCTION pika_notify_removed_predecessor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pika_notify_issue_unblocked(NEW.target_project, NEW.target_issue, NEW.created_at, NEW.author)
    FROM pika_issues predecessor
    WHERE predecessor.project_id = NEW.source_project AND predecessor.id = NEW.source_issue
      AND predecessor.status NOT IN ('done', 'canceled');
    RETURN NEW;
END;
$$;

CREATE TRIGGER pika_predecessor_removed_notifications AFTER INSERT ON pika_issue_relation_events
FOR EACH ROW WHEN (NEW.kind = 'blocks' AND NOT NEW.added)
EXECUTE FUNCTION pika_notify_removed_predecessor();
