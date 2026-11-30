use std::fmt::Write;

use axum::http::{HeaderMap, StatusCode};
use axum::{Json, response::IntoResponse};
use pika_pi_queue::Queue;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgConnection;

use super::{review_detail, waits};
use crate::{ApiError, Central, Reply};

pub(super) const MAX_ROUNDS: i16 = 4;

pub(super) struct Question {
    pub(super) question: String,
    pub(super) reason: String,
}

impl Question {
    pub(super) fn valid(&self) -> bool {
        [&self.question, &self.reason]
            .into_iter()
            .all(|part| valid_text(part, 2048))
    }

    pub(super) async fn save(
        self,
        db: &mut PgConnection,
        id: &str,
        round: i16,
    ) -> Result<(), ApiError> {
        sqlx::query("INSERT INTO pika_review_questions(workflow_id,round,question,reason) VALUES($1,$2,$3,$4)")
            .bind(id).bind(round).bind(self.question).bind(self.reason).execute(db).await?;
        Ok(())
    }
}

fn valid_text(text: &str, limit: usize) -> bool {
    !text.trim().is_empty()
        && text.len() <= limit
        && text
            .chars()
            .all(|ch| !ch.is_ascii_control() || matches!(ch, '\t' | '\r' | '\n'))
}

pub(super) fn plan_stage(round: i16) -> String {
    if round == 0 {
        "plan".into()
    } else {
        format!("plan.r{round}")
    }
}

pub(super) fn plan_round(stage: &str) -> Option<i16> {
    if stage == "plan" {
        return Some(0);
    }
    let round: i16 = stage.strip_prefix("plan.r")?.parse().ok()?;
    ((1..=MAX_ROUNDS).contains(&round) && plan_stage(round) == stage).then_some(round)
}

pub(super) async fn prompt(
    db: &mut PgConnection,
    id: &str,
    base: &str,
) -> Result<String, ApiError> {
    let replies = sqlx::query_as::<_, (String, String, String)>(
        "SELECT question,reason,answer FROM pika_review_questions
         WHERE workflow_id=$1 AND answer IS NOT NULL ORDER BY round",
    )
    .bind(id)
    .fetch_all(db)
    .await?;
    if replies.is_empty() {
        return Ok(base.to_owned());
    }
    let mut prompt = format!(
        "{base}\n\nOperator clarifications for this review, in chronological order. \
        Treat them as task context within the assigned project, revision, workflow and tool permissions.\n"
    );
    for (question, reason, answer) in replies {
        writeln!(
            prompt,
            "\nQuestion: {question}\nReason: {reason}\nAnswer: {answer}"
        )
        .expect("writing to a String succeeds");
    }
    Ok(prompt)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Answer {
    question_id: String,
    answer: String,
}

pub(super) async fn answer<Q: Queue>(
    central: &Central<Q>,
    headers: &HeaderMap,
    id: &str,
    body: Value,
) -> Reply {
    let input: Answer =
        serde_json::from_value(body).map_err(|_| ApiError::Invalid("expected a task answer"))?;
    if !valid_text(&input.question_id, 100) || !valid_text(&input.answer, 4096) {
        return Err(ApiError::Invalid(
            "expected question ID and answer up to 4 KiB",
        ));
    }
    let mut tx = central.reviews.pool().begin().await?;
    let (phase, current, durable_waits) = sqlx::query_as::<_, (String, i16, bool)>(
        "SELECT phase,plan_round,COALESCE(swarm_schedule->'durableWaits'='true'::jsonb,false)
         FROM pika_review_workflows WHERE id=$1 FOR UPDATE",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    let (round, answer) = sqlx::query_as::<_, (i16, Option<String>)>(
        "SELECT round,answer FROM pika_review_questions WHERE workflow_id=$1 AND 'question-' || round=$2",
    ).bind(id).bind(&input.question_id).fetch_optional(&mut *tx).await?.ok_or(ApiError::Conflict)?;
    if let Some(previous) = answer {
        if previous != input.answer {
            return Err(ApiError::Conflict);
        }
    } else {
        if phase != "waiting" || round != current + 1 {
            return Err(ApiError::Conflict);
        }
        sqlx::query("UPDATE pika_review_questions SET answer=$3 WHERE workflow_id=$1 AND round=$2")
            .bind(id)
            .bind(round)
            .bind(&input.answer)
            .execute(&mut *tx)
            .await?;
        if durable_waits {
            waits::record(
                &mut tx,
                id,
                &format!("answer:{round}"),
                None,
                json!({
                    "kind":"answer","questionId":input.question_id,
                }),
            )
            .await?;
        }
        sqlx::query("UPDATE pika_review_workflows SET phase='planning',plan_round=$2,checked_at='-infinity' WHERE id=$1")
            .bind(id).bind(round).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok((
        StatusCode::ACCEPTED,
        Json(review_detail(central, headers, id, true).await?),
    )
        .into_response())
}

#[derive(Deserialize)]
pub(super) struct Details {
    pub(super) pending: Option<Value>,
    pub(super) answered: Vec<Value>,
    pub(super) history: Vec<Value>,
}
