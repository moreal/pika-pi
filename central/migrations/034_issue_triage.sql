ALTER TABLE pika_issues
    ADD COLUMN status text NOT NULL DEFAULT 'backlog'
        CHECK (status IN ('backlog', 'todo', 'in_progress', 'done', 'canceled')),
    ADD COLUMN priority text NOT NULL DEFAULT 'none'
        CHECK (priority IN ('none', 'low', 'normal', 'high', 'urgent'));
