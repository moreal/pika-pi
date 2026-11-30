ALTER TABLE pika_issue_comments
    ADD COLUMN mentioned_member_ids uuid[] NOT NULL DEFAULT '{}';

ALTER TABLE pika_workspace_notifications
    ADD COLUMN comment_cursor bigint,
    ADD COLUMN mentioned boolean NOT NULL DEFAULT false;

CREATE FUNCTION pika_notify_issue_comment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO pika_workspace_notifications (
        account_key, project_id, issue_id, kind, created_at, actor_name, comment_cursor, mentioned
    )
    SELECT recipient.account_key, NEW.project_id, NEW.issue_id, 'comment', NEW.created_at,
           NEW.author->>'name', NEW.cursor, bool_or(recipient.mentioned)
    FROM (
        SELECT account_key, false AS mentioned FROM pika_issue_follows
        WHERE project_id=NEW.project_id AND issue_id=NEW.issue_id
        UNION ALL
        SELECT account_key, true FROM pika_workspace_members WHERE id=ANY(NEW.mentioned_member_ids)
    ) recipient
    WHERE recipient.account_key IS DISTINCT FROM NEW.author->>'accountKey'
    GROUP BY recipient.account_key
    ORDER BY recipient.account_key;
    RETURN NEW;
END;
$$;

DROP TRIGGER pika_issue_comment_notifications ON pika_issue_comments;
CREATE TRIGGER pika_issue_comment_notifications AFTER INSERT ON pika_issue_comments
FOR EACH ROW EXECUTE FUNCTION pika_notify_issue_comment();
