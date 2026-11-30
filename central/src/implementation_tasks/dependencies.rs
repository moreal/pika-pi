use serde_json::json;
use sqlx::types::Json as DbJson;

use super::{append_event, trace};
use crate::{ApiError, Central};

const PREREQUISITE_FAILED: &str = "A prerequisite task did not succeed.";

impl<Q> Central<Q> {
    pub async fn advance_implementation_dependencies(&self) -> Result<(), &'static str> {
        advance(self)
            .await
            .map_err(|_| "could not advance implementation dependencies")
    }
}

async fn advance<Q>(central: &Central<Q>) -> Result<(), ApiError> {
    for _ in 0..32 {
        let mut tx = central.reviews.pool().begin().await?;
        let id = sqlx::query_scalar::<_, String>(
            "SELECT task.id FROM pika_implementation_tasks task
             WHERE task.state='queued' AND NOT task.dispatched AND EXISTS (
                 SELECT 1 FROM pika_implementation_task_dependencies dependency
                 JOIN pika_implementation_tasks prerequisite
                   ON prerequisite.group_id=dependency.group_id
                   AND prerequisite.project=dependency.prerequisite_project
                 WHERE dependency.group_id=task.group_id AND dependency.project=task.project
                   AND prerequisite.state IN ('failed','cancelled')
             )
             ORDER BY task.created_at,task.id LIMIT 1 FOR UPDATE OF task SKIP LOCKED",
        )
        .fetch_optional(&mut *tx)
        .await?;
        let Some(id) = id else {
            break;
        };
        sqlx::query(
            "UPDATE pika_implementation_tasks SET phase='failed',state='failed',
                observation=observation || $2 WHERE id=$1",
        )
        .bind(&id)
        .bind(DbJson(json!({"error":PREREQUISITE_FAILED})))
        .execute(&mut *tx)
        .await?;
        append_event(
            &mut tx,
            &id,
            json!({"phase":"failed","state":"failed","error":PREREQUISITE_FAILED}),
        )
        .await?;
        tx.commit().await?;
        trace::export(central, &id);
    }
    Ok(())
}
