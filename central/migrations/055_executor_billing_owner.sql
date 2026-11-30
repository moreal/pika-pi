ALTER TABLE pika_implementation_executor_grants
    ADD COLUMN billing_owner_digest bytea REFERENCES pika_implementation_executor_issued_tokens(digest);
