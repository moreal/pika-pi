CREATE TABLE pika_implementation_group_plans (
    group_id text PRIMARY KEY REFERENCES pika_implementation_task_groups(id),
    project text NOT NULL REFERENCES pika_projects(id),
    operator_requested boolean NOT NULL,
    upstream_traceparent text,
    job jsonb NOT NULL,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','applied','failed','cancelled')),
    checked_at timestamptz NOT NULL DEFAULT '-infinity',
    error text
);

CREATE INDEX pika_implementation_group_plans_pending
    ON pika_implementation_group_plans(checked_at,group_id) WHERE state='pending';

ALTER VIEW pika_implementation_task_group_details RENAME TO pika_implementation_task_group_members;

CREATE VIEW pika_implementation_task_group_details AS
SELECT members.id, members.created_at,
    COALESCE(members.operator_visible, (
        SELECT bool_and(target->>'issueId' IS NOT NULL)
        FROM jsonb_array_elements(task_group.request->'targets') target
    )) AS operator_visible,
    CASE plan.state WHEN 'pending' THEN 'queued' WHEN 'failed' THEN 'failed'
        WHEN 'cancelled' THEN 'cancelled' ELSE members.state END AS state,
    CASE
        WHEN plan.state IS NULL THEN members.document
        WHEN plan.state='applied' THEN members.document || jsonb_build_object('planning', planning.document)
        ELSE members.document || jsonb_build_object(
            'state', CASE plan.state WHEN 'pending' THEN 'queued' ELSE plan.state END,
            'phase', CASE plan.state WHEN 'pending' THEN 'planning' ELSE plan.state END,
            'cancellable', plan.state='pending',
            'targets', (
                SELECT jsonb_agg(jsonb_build_object(
                    'id', NULL, 'project', target->'project', 'issueId', target->'issueId',
                    'outcome', COALESCE(target->'outcome', task_group.request->'outcome'),
                    'constraints', COALESCE(target->'constraints', '[]'::jsonb),
                    'criteria', COALESCE(target->'criteria', '[]'::jsonb),
                    'dependsOn', COALESCE(target->'dependsOn', '[]'::jsonb),
                    'state', CASE plan.state WHEN 'pending' THEN 'queued' ELSE plan.state END,
                    'phase', CASE plan.state WHEN 'pending' THEN 'planning' ELSE plan.state END,
                    'cancelRequested', plan.state='cancelled'
                ) ORDER BY position)
                FROM jsonb_array_elements(task_group.request->'targets') WITH ORDINALITY AS targets(target,position)
            ),
            'planning', planning.document
        )
    END AS document
FROM pika_implementation_task_group_members members
JOIN pika_implementation_task_groups task_group USING (id)
LEFT JOIN pika_implementation_group_plans plan ON plan.group_id=members.id
CROSS JOIN LATERAL (
    SELECT jsonb_strip_nulls(jsonb_build_object('project', plan.project, 'state', plan.state, 'error', plan.error)) AS document
) planning;
