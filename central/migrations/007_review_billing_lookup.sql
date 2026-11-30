CREATE INDEX pika_review_job_digest ON pika_review_workflows (encode(sha256(id::bytea), 'hex'));
