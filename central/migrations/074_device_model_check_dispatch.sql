CREATE FUNCTION pika_model_check_needs_repair(outcome text, reason text)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT COALESCE(outcome='failed' AND reason IN ('configuration','credentials','access_denied'), false);
$$;

CREATE OR REPLACE FUNCTION pika_executor_model_check_blocks_dispatch(target_project text, target_executor text, credential bytea)
RETURNS boolean LANGUAGE sql STABLE STRICT PARALLEL SAFE AS $$
    SELECT EXISTS (
        SELECT 1 FROM pika_implementation_executor_model_checks
        WHERE project=target_project AND executor_id=target_executor AND credential_digest=credential
          AND pika_model_check_needs_repair(outcome, reason)
    );
$$;
