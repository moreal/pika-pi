ALTER TABLE pika_review_workflows
    ADD COLUMN effective_criteria jsonb,
    ADD COLUMN criterion_results jsonb;
