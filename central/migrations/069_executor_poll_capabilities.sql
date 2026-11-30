ALTER TABLE pika_implementation_executor_bindings ADD COLUMN unsupported_task_fields text[];

CREATE FUNCTION pika_implementation_has_pending_prerequisites(task_group text, task_project text)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT 1 FROM pika_implementation_task_dependencies dependency
        JOIN pika_implementation_tasks prerequisite
          ON prerequisite.group_id=dependency.group_id
          AND prerequisite.project=dependency.prerequisite_project
        WHERE dependency.group_id=task_group AND dependency.project=task_project
          AND prerequisite.state<>'succeeded'
    );
$$;
