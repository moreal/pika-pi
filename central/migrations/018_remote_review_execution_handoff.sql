UPDATE pika_implementation_tasks AS task
SET execution_slot = false
FROM pika_implementation_remote_reviews AS link
JOIN pika_review_workflows AS review ON review.id = link.review_id
WHERE task.id = link.task_id
  AND task.execution_slot
  AND task.state = 'running'
  AND task.phase = 'delegated'
  AND task.observation->'remoteReviewRequested' = 'true'::jsonb
  AND review.phase IN ('planning', 'reviewing', 'synthesizing', 'cancelling');
