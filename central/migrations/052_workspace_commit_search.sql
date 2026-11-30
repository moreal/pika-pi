CREATE INDEX pika_implementation_applied_commit_search
    ON pika_implementation_tasks ((observation->>'commitSha') COLLATE "C")
    WHERE issue_id IS NOT NULL AND observation->>'commitSha' IS NOT NULL;
