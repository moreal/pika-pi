CREATE TABLE pika_review_snapshots (
    project text NOT NULL,
    sha256 text NOT NULL,
    revision text NOT NULL,
    content bytea NOT NULL,
    PRIMARY KEY (project, sha256)
);
