use std::collections::HashSet;

use pika_pi_queue::{Job, Queue};
use sqlx::{PgConnection, PgPool, types::Json as DbJson};

use crate::ApiError;

const RUNNABLE_PHASES: [&str; 3] = ["planning", "reviewing", "synthesizing"];

pub(super) async fn pending(
    db: &mut PgConnection,
    workflow: &str,
) -> Result<HashSet<String>, ApiError> {
    Ok(sqlx::query_scalar::<_, String>(
        "SELECT job_id FROM pika_review_dispatches WHERE workflow_id=$1",
    )
    .bind(workflow)
    .fetch_all(db)
    .await?
    .into_iter()
    .collect())
}

pub(super) async fn stage(db: &mut PgConnection, workflow: &str, job: Job) -> Result<(), ApiError> {
    sqlx::query("INSERT INTO pika_review_dispatches(workflow_id, job_id, job) VALUES($1,$2,$3) ON CONFLICT(job_id) DO NOTHING")
        .bind(workflow).bind(&job.id).bind(DbJson(&job)).execute(db).await?;
    Ok(())
}

pub(super) async fn discard(db: &mut PgConnection, workflow: &str) -> Result<(), ApiError> {
    sqlx::query("DELETE FROM pika_review_dispatches WHERE workflow_id=$1")
        .bind(workflow)
        .execute(db)
        .await?;
    Ok(())
}

pub(super) async fn publish<Q: Queue>(pool: &PgPool, queue: &Q) -> Result<(), ApiError> {
    let mut error = None;
    for _ in 0..32 {
        let mut tx = pool.begin().await?;
        let workflow = sqlx::query_scalar::<_, String>(
            "SELECT workflow.id FROM (
                 SELECT DISTINCT ON (workflow_id) workflow_id,retry_at,position
                 FROM pika_review_dispatches ORDER BY workflow_id,position
             ) head JOIN pika_review_workflows workflow ON workflow.id=head.workflow_id
             WHERE workflow.phase=ANY($1) AND head.retry_at<=clock_timestamp()
             ORDER BY head.position LIMIT 1 FOR UPDATE OF workflow SKIP LOCKED",
        )
        .bind(&RUNNABLE_PHASES[..])
        .fetch_optional(&mut *tx)
        .await?;
        let Some(workflow) = workflow else { break };
        let jobs = sqlx::query_as::<_, (DbJson<Job>, bool)>(
            "SELECT job,retry_at<=clock_timestamp() FROM pika_review_dispatches
             WHERE workflow_id=$1 ORDER BY position",
        )
        .bind(&workflow)
        .fetch_all(&mut *tx)
        .await?;
        for (DbJson(job), ready) in jobs {
            if !ready {
                break;
            }
            if let Err(failure) = queue.submit(&job).await {
                sqlx::query("UPDATE pika_review_dispatches SET retry_at=clock_timestamp()+interval '1 second' WHERE job_id=$1")
                    .bind(&job.id).execute(&mut *tx).await?;
                error = Some(ApiError::from(failure));
                break;
            }
            sqlx::query("DELETE FROM pika_review_dispatches WHERE job_id=$1")
                .bind(&job.id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
    }
    error.map_or(Ok(()), Err)
}
