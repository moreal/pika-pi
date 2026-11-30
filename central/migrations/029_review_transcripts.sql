CREATE TABLE pika_review_transcripts (
    workflow_id text NOT NULL REFERENCES pika_review_workflows(id) ON DELETE CASCADE,
    stage text NOT NULL,
    generation int NOT NULL CHECK (generation > 0),
    session_id text NOT NULL CHECK (length(session_id) = 36),
    body bytea NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 131072),
    PRIMARY KEY (workflow_id, stage, generation)
);
