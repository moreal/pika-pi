CREATE TABLE pika_implementation_task_questions (
    position bigint GENERATED ALWAYS AS IDENTITY,
    task_id text NOT NULL REFERENCES pika_implementation_tasks(id) ON DELETE CASCADE,
    question_id text NOT NULL,
    question text NOT NULL,
    reason text NOT NULL,
    PRIMARY KEY (task_id, question_id)
);

INSERT INTO pika_implementation_task_questions (task_id, question_id, question, reason)
SELECT id, observation->'question'->>'id', observation->'question'->>'question', observation->'question'->>'reason'
FROM pika_implementation_tasks
WHERE jsonb_typeof(observation->'question'->'id') = 'string'
  AND jsonb_typeof(observation->'question'->'question') = 'string'
  AND jsonb_typeof(observation->'question'->'reason') = 'string';
