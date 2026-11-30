CREATE TABLE pika_implementation_task_dependencies (
    group_id text NOT NULL,
    project text NOT NULL,
    prerequisite_project text NOT NULL,
    PRIMARY KEY (group_id, project, prerequisite_project),
    FOREIGN KEY (group_id, project) REFERENCES pika_implementation_tasks(group_id, project),
    FOREIGN KEY (group_id, prerequisite_project) REFERENCES pika_implementation_tasks(group_id, project),
    CHECK (project <> prerequisite_project)
);

CREATE OR REPLACE VIEW pika_implementation_task_group_details AS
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
            'outcome', task.request->>'outcome',
            'constraints', task.request->'constraints', 'criteria', task.request->'criteria',
            'dependsOn', COALESCE((
                SELECT jsonb_agg(prerequisite_project ORDER BY prerequisite_project)
                FROM pika_implementation_task_dependencies edge
                WHERE edge.group_id = task.group_id AND edge.project = task.project
            ), '[]'::jsonb),
            'state', state, 'phase', phase, 'cancelRequested', cancel_requested)
            ORDER BY group_position) AS targets
    FROM pika_implementation_tasks task WHERE task.group_id = task_group.id
) members;
