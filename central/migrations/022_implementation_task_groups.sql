CREATE TABLE pika_implementation_task_groups (
    id text PRIMARY KEY,
    request jsonb NOT NULL,
    trace_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX pika_implementation_task_group_listing
    ON pika_implementation_task_groups(created_at DESC, id DESC);

ALTER TABLE pika_implementation_tasks
    ADD COLUMN group_id text REFERENCES pika_implementation_task_groups(id),
    ADD COLUMN group_position integer,
    ADD CHECK ((group_id IS NULL AND group_position IS NULL)
        OR (group_id IS NOT NULL AND group_position IS NOT NULL AND group_position BETWEEN 0 AND 7)),
    ADD UNIQUE (group_id, group_position),
    ADD UNIQUE (group_id, project);

CREATE VIEW pika_implementation_task_group_details AS
SELECT task_group.id, task_group.created_at, members.operator_visible, members.state,
    jsonb_build_object(
        'id', task_group.id, 'kind', 'implementation-group',
        'outcome', task_group.request->'outcome', 'traceId', task_group.trace_id,
        'createdAtMs', (extract(epoch FROM task_group.created_at)*1000)::bigint,
        'state', members.state, 'phase', members.state,
        'cancellable', members.cancellable, 'targets', members.targets
    ) AS document
FROM pika_implementation_task_groups task_group
CROSS JOIN LATERAL (
    SELECT bool_and(issue_id IS NOT NULL) AS operator_visible,
        bool_or(NOT cancel_requested AND phase <> 'reviewed' AND state IN ('queued', 'running', 'waiting')) AS cancellable,
        CASE
            WHEN bool_or(state = 'running') THEN 'running'
            WHEN bool_or(state = 'waiting') THEN 'waiting'
            WHEN bool_or(state = 'queued') THEN 'queued'
            WHEN bool_or(state = 'failed') THEN 'failed'
            WHEN bool_or(state = 'cancelled') THEN 'cancelled'
            ELSE 'succeeded'
        END AS state,
        jsonb_agg(jsonb_build_object('id', id, 'project', project, 'issueId', issue_id,
            'state', state, 'phase', phase, 'cancelRequested', cancel_requested)
            ORDER BY group_position) AS targets
    FROM pika_implementation_tasks WHERE group_id = task_group.id
) members;
