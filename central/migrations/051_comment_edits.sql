ALTER TABLE pika_issue_comments
    ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    ADD COLUMN edited_at timestamptz;

CREATE TABLE pika_issue_comment_originals (
    comment_cursor bigint PRIMARY KEY REFERENCES pika_issue_comments(cursor) ON DELETE CASCADE,
    body_sha256 bytea NOT NULL CHECK (octet_length(body_sha256) = 32)
);
