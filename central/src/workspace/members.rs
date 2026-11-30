use axum::{
    Json,
    extract::{Query, State},
    http::{HeaderMap, header},
    response::IntoResponse,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::PgPool;

use crate::{ApiError, Central, Reply, WorkspacePrincipal, workspace_auth::OperatorIdentity};

pub(super) fn is_member_id(id: &str) -> bool {
    id.len() == 36
        && id
            .bytes()
            .enumerate()
            .all(|(position, byte)| match position {
                8 | 13 | 18 | 23 => byte == b'-',
                _ => byte.is_ascii_hexdigit(),
            })
}

pub(crate) async fn register(
    database: &PgPool,
    account: &OperatorIdentity,
) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO pika_workspace_members (account_key, display_name, handle) VALUES ($1,$2,$3)
         ON CONFLICT (account_key) DO UPDATE
         SET display_name=EXCLUDED.display_name, handle=EXCLUDED.handle
         WHERE (pika_workspace_members.display_name, pika_workspace_members.handle)
             IS DISTINCT FROM (EXCLUDED.display_name, EXCLUDED.handle)",
    )
    .bind(&account.key)
    .bind(&account.name)
    .bind(&account.handle)
    .execute(database)
    .await?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MemberQuery {
    q: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Member {
    id: String,
    name: String,
    handle: Option<String>,
    is_me: bool,
}

pub(super) async fn list<Q>(
    State(central): State<Central<Q>>,
    Query(query): Query<MemberQuery>,
    headers: HeaderMap,
) -> Reply {
    let WorkspacePrincipal::Account(account) = central.workspace_principal(&headers)? else {
        return Err(ApiError::Unauthorized);
    };
    let term = super::search_term(query.q.as_deref())?;
    let rows = sqlx::query_as::<_, (String, String, Option<String>, bool)>(
        "SELECT id::text, display_name, handle, account_key=$1 AS is_me
         FROM pika_workspace_members
         WHERE ($2::text IS NULL OR strpos(lower(display_name), lower($2)) > 0
             OR strpos(lower(handle), lower($2)) > 0)
         ORDER BY is_me DESC, lower(display_name), lower(handle), id LIMIT 30",
    )
    .bind(&account.key)
    .bind(term)
    .fetch_all(central.reviews.pool())
    .await?;
    let members: Vec<_> = rows
        .into_iter()
        .map(|(id, name, handle, is_me)| Member {
            id,
            name,
            handle,
            is_me,
        })
        .collect();
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "members": members })),
    )
        .into_response())
}
