CREATE FUNCTION pika_implementation_result_search_text(observation jsonb)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT observation->'resultSummary'->>'markdown'
    WHERE observation->'resultSummary'->>'patchSha256' = observation->>'patchSha256';
$$;

CREATE FUNCTION pika_review_finding_search_text(findings jsonb)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT string_agg(finding->>'message', E'\n' ORDER BY ordinal)
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(findings)='array' THEN findings ELSE '[]' END)
         WITH ORDINALITY AS item(finding, ordinal);
$$;

CREATE INDEX pika_workspace_implementation_result_search ON pika_implementation_tasks
    USING gin (to_tsvector('simple'::regconfig, pika_implementation_result_search_text(observation)))
    WHERE issue_id IS NOT NULL AND state='succeeded' AND observation->>'commitSha' IS NOT NULL;

CREATE INDEX pika_workspace_review_finding_search ON pika_review_workflows
    USING gin (to_tsvector('simple'::regconfig, pika_review_finding_search_text(findings)))
    WHERE issue_id IS NOT NULL AND phase IN ('completed','partial');
