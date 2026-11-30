ALTER TABLE pika_queue_attempts
    ADD COLUMN cleanup_confirmed_at timestamptz;
