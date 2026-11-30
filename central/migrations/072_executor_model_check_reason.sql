ALTER TABLE pika_implementation_executor_model_checks ADD COLUMN reason text
    CHECK (reason IS NULL OR outcome='failed');
