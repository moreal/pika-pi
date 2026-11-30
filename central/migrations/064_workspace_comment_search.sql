CREATE INDEX pika_issue_comments_workspace_search
    ON pika_issue_comments USING gin (to_tsvector('simple'::regconfig, body));
