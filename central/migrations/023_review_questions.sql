ALTER TABLE pika_review_workflows
    DROP CONSTRAINT pika_review_workflows_phase_check,
    ADD CHECK (phase IN ('planning', 'waiting', 'reviewing', 'synthesizing', 'cancelling',
                         'cancelled', 'completed', 'partial', 'failed')),
    ADD COLUMN plan_round smallint NOT NULL DEFAULT 0 CHECK (plan_round BETWEEN 0 AND 4);

CREATE TABLE pika_review_questions (
    workflow_id text NOT NULL REFERENCES pika_review_workflows(id) ON DELETE CASCADE,
    round smallint NOT NULL CHECK (round BETWEEN 1 AND 4),
    question text NOT NULL CHECK (octet_length(question) BETWEEN 1 AND 2048),
    reason text NOT NULL CHECK (octet_length(reason) BETWEEN 1 AND 2048),
    answer text CHECK (octet_length(answer) BETWEEN 1 AND 4096),
    PRIMARY KEY (workflow_id, round)
);
