WITH project_total AS (
    SELECT COALESCE(sum(cost_nano_usd), 0) AS spent,
           COALESCE(sum(reserved_nano_usd) FILTER (WHERE cost_nano_usd IS NULL), 0) AS reserved
    FROM pika_model_requests WHERE project = $1
), usage_total AS (
    SELECT COALESCE(sum(cost_nano_usd), 0) AS spent,
           count(*) FILTER (WHERE reported AND usage IS NULL) AS unknown,
           count(*) FILTER (WHERE usage IS NOT NULL) AS known,
           COALESCE(sum((usage->>'input')::bigint), 0) AS input,
           COALESCE(sum((usage->>'output')::bigint), 0) AS output,
           COALESCE(sum((usage->>'cacheRead')::bigint), 0) AS cache_read,
           COALESCE(sum((usage->>'cacheWrite')::bigint), 0) AS cache_write
    FROM pika_model_requests WHERE project = $1 AND ($2::text IS NULL OR run = $2)
)
SELECT jsonb_build_object(
    'project', id,
    'run', $2::text,
    'budget', jsonb_build_object(
        'limitNanoUsd', budget_nano_usd::text,
        'estimatedSpentNanoUsd', project_total.spent::text,
        'reservedNanoUsd', reserved::text,
        'availableNanoUsd', (budget_nano_usd - project_total.spent - reserved)::text
    ),
    'usage', jsonb_build_object(
        'estimatedCostNanoUsd', usage_total.spent::text,
        'unknownRequests', unknown,
        'reportedRequests', known,
        'tokens', jsonb_build_object(
            'input', input::text, 'output', output::text,
            'cacheRead', cache_read::text, 'cacheWrite', cache_write::text
        )
    )
)
FROM pika_projects CROSS JOIN project_total CROSS JOIN usage_total WHERE id = $1
