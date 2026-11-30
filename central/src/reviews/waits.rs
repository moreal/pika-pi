use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{PgConnection, types::Json as DbJson};

use crate::ApiError;

pub(super) const CAPABILITY: &str = "review.wait";
pub(super) const MAX_ROUNDS: i16 = 16;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Condition {
    after_cursor: i64,
    slot: Option<String>,
    timeout_ms: Option<i64>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Action {
    Wait(Condition),
    Continue,
}

pub(super) fn stage(round: i16) -> String {
    format!("wake.r{round}")
}

pub(super) fn round(stage_id: &str) -> Option<i16> {
    let round = stage_id.strip_prefix("wake.r")?.parse().ok()?;
    ((1..=MAX_ROUNDS).contains(&round) && stage(round) == stage_id).then_some(round)
}

pub(super) async fn cursor(db: &mut PgConnection, id: &str) -> Result<i64, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT COALESCE(max(cursor),0) FROM pika_review_wake_events WHERE workflow_id=$1",
    )
    .bind(id)
    .fetch_one(db)
    .await?)
}

pub(super) async fn record(
    db: &mut PgConnection,
    id: &str,
    source: &str,
    occurred_at_ms: Option<i64>,
    event: Value,
) -> Result<i64, ApiError> {
    let cursor = sqlx::query_scalar(
        "WITH existing AS (
            SELECT cursor FROM pika_review_wake_events WHERE workflow_id=$1 AND source=$2
        ), inserted AS (
            INSERT INTO pika_review_wake_events (workflow_id,source,event,occurred_at)
            SELECT $1,$2,$3,COALESCE(to_timestamp($4::bigint / 1000.0),clock_timestamp())
            WHERE NOT EXISTS (SELECT 1 FROM existing)
            RETURNING cursor
        )
        SELECT cursor FROM existing UNION ALL SELECT cursor FROM inserted",
    )
    .bind(id)
    .bind(source)
    .bind(DbJson(event))
    .bind(occurred_at_ms)
    .fetch_one(db)
    .await?;
    Ok(cursor)
}

pub(super) async fn register(
    db: &mut PgConnection,
    id: &str,
    round: i16,
    offered: i64,
    slots: &[String],
    condition: Condition,
) -> Result<bool, ApiError> {
    let Condition {
        after_cursor,
        slot,
        timeout_ms,
    } = condition;
    if !(1..=MAX_ROUNDS).contains(&round)
        || after_cursor != offered
        || (slot.is_none() && timeout_ms.is_none())
        || slot.as_ref().is_some_and(|slot| !slots.contains(slot))
        || timeout_ms.is_some_and(|ms| !(1..=86_400_000).contains(&ms))
    {
        return Ok(false);
    }
    if let Some(slot) = &slot
        && sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (
        SELECT 1 FROM pika_review_wake_events WHERE workflow_id=$1 AND source=$2 AND cursor<=$3
    )",
        )
        .bind(id)
        .bind(format!("child:{slot}"))
        .bind(after_cursor)
        .fetch_one(&mut *db)
        .await?
    {
        return Ok(false);
    }
    sqlx::query(
        "INSERT INTO pika_review_waits(workflow_id,round,after_cursor,slot,due_at)
        VALUES ($1,$2,$3,$4,clock_timestamp()+$5::bigint*interval '1 millisecond')",
    )
    .bind(id)
    .bind(round)
    .bind(after_cursor)
    .bind(slot)
    .bind(timeout_ms)
    .execute(&mut *db)
    .await?;
    sqlx::query("UPDATE pika_review_workflows SET wake_round=$2 WHERE id=$1")
        .bind(id)
        .bind(round)
        .execute(db)
        .await?;
    Ok(true)
}

pub(super) struct Awaiting {
    pub(super) event_cursor: Option<i64>,
    slot: Option<String>,
    after_cursor: i64,
    elapsed: bool,
}

pub(super) async fn active(
    db: &mut PgConnection,
    id: &str,
    round: i16,
) -> Result<Option<Awaiting>, ApiError> {
    Ok(
        sqlx::query_as::<_, (Option<i64>, Option<String>, i64, bool)>(
            "SELECT event_cursor,slot,after_cursor,COALESCE(due_at<=clock_timestamp(),false)
         FROM pika_review_waits WHERE workflow_id=$1 AND round=$2 AND NOT handled",
        )
        .bind(id)
        .bind(round)
        .fetch_optional(db)
        .await?
        .map(|(event_cursor, slot, after_cursor, elapsed)| Awaiting {
            event_cursor,
            slot,
            after_cursor,
            elapsed,
        }),
    )
}

pub(super) async fn select_event(
    db: &mut PgConnection,
    id: &str,
    round: i16,
    wait: Awaiting,
) -> Result<Option<(i64, Value)>, ApiError> {
    let deadline = format!("deadline:{round}");
    if wait.elapsed {
        record(db, id, &deadline, None, json!({"kind":"deadline"})).await?;
    }
    let event = sqlx::query_as::<_, (i64, DbJson<Value>)>(
        "SELECT cursor,event FROM pika_review_wake_events event
         JOIN pika_review_waits waiting ON waiting.workflow_id=event.workflow_id AND waiting.round=$5
         WHERE event.workflow_id=$1 AND cursor>$2
         AND (source=$3 OR (source=$4 AND (due_at IS NULL OR occurred_at<=due_at)))
         ORDER BY cursor LIMIT 1",
    )
    .bind(id)
    .bind(wait.after_cursor)
    .bind(deadline)
    .bind(wait.slot.map(|slot| format!("child:{slot}")))
    .bind(round)
    .fetch_optional(&mut *db)
    .await?;
    if let Some((cursor, DbJson(mut event))) = event {
        sqlx::query(
            "UPDATE pika_review_waits SET event_cursor=$3 WHERE workflow_id=$1 AND round=$2",
        )
        .bind(id)
        .bind(round)
        .bind(cursor)
        .execute(db)
        .await?;
        event["cursor"] = json!(cursor);
        return Ok(Some((cursor, event)));
    }
    Ok(None)
}

pub(super) async fn handled(db: &mut PgConnection, id: &str, round: i16) -> Result<(), ApiError> {
    sqlx::query("UPDATE pika_review_waits SET handled=true WHERE workflow_id=$1 AND round=$2")
        .bind(id)
        .bind(round)
        .execute(db)
        .await?;
    Ok(())
}
