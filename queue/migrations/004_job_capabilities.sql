ALTER TABLE pika_queue_jobs
    ADD COLUMN required_capabilities text[] NOT NULL DEFAULT '{}';
