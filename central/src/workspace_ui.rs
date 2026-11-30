use std::{
    fs,
    path::{Path as FsPath, PathBuf},
};

use axum::{
    Router,
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
};
use pika_pi_queue::Queue;
use serde::Deserialize;
use subtle::ConstantTimeEq;

use crate::{
    ApiError, Central, Reply, WorkspaceAccess, WorkspacePrincipal,
    workspace_auth::{PENDING_COOKIE, WorkspaceAuth, browser_draft_scope, expired_cookie},
};

#[derive(Clone)]
pub struct WorkspaceUi {
    root: PathBuf,
    pub operator: Option<[u8; 32]>,
    pub oidc: Option<WorkspaceAuth>,
}

impl WorkspaceUi {
    pub fn open(
        root: &FsPath,
        operator: Option<[u8; 32]>,
        oidc: Option<WorkspaceAuth>,
    ) -> Result<Self, crate::StartupError> {
        let root = root.canonicalize()?;
        if !root.join("central.html").is_file() {
            return Err("workspace build is missing central.html".into());
        }
        Ok(Self {
            root,
            operator,
            oidc,
        })
    }

    pub fn accepts(&self, credential: &[u8; 32]) -> bool {
        self.operator
            .as_ref()
            .is_some_and(|operator| bool::from(credential.ct_eq(operator)))
    }
}

pub fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route("/", get(home::<Q>))
        .route("/workspace", get(index::<Q>))
        .route("/workspace/{*path}", get(index::<Q>))
        .route("/assets/{name}", get(asset::<Q>))
        .route("/v1/operator/session", get(session::<Q>))
        .route("/v1/operator/profile", get(profile::<Q>))
        .route("/v1/operator/sign-in", get(sign_in::<Q>))
        .route("/v1/operator/oidc/start", get(start::<Q>))
        .route("/v1/operator/oidc/callback", get(callback::<Q>))
        .route("/v1/operator/logout", post(logout::<Q>))
}

async fn sign_in<Q>(State(central): State<Central<Q>>) -> Reply {
    let ui = central.workspace_ui.ok_or(ApiError::NotFound)?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        axum::Json(serde_json::json!({
            "oidc": ui.oidc.is_some(),
            "token": ui.operator.is_some(),
        })),
    )
        .into_response())
}

#[derive(Deserialize)]
struct Start {
    next: Option<String>,
}

fn redirect(location: &str) -> Response {
    (
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
        ],
        Redirect::to(location),
    )
        .into_response()
}

async fn start<Q>(State(central): State<Central<Q>>, Query(query): Query<Start>) -> Reply {
    let oidc = central
        .workspace_ui
        .and_then(|ui| ui.oidc)
        .ok_or(ApiError::NotFound)?;
    let (url, cookie) = oidc.begin(query.next.as_deref()).await?;
    let mut response = redirect(url.as_str());
    response.headers_mut().append(header::SET_COOKIE, cookie);
    Ok(response)
}

#[derive(Deserialize)]
struct Callback {
    code: Option<String>,
    state: Option<String>,
}

async fn callback<Q>(
    State(central): State<Central<Q>>,
    headers: HeaderMap,
    Query(query): Query<Callback>,
) -> Reply {
    let oidc = central
        .workspace_ui
        .and_then(|ui| ui.oidc)
        .ok_or(ApiError::NotFound)?;
    let mut response = match (query.state, query.code) {
        (Some(state), Some(code)) => match oidc.finish(central.reviews.pool(), &headers, &state, code).await {
            Ok((destination, session)) => {
                let mut response = redirect(&destination);
                response.headers_mut().append(header::SET_COOKIE, session);
                response
            }
            Err(_) => redirect("/workspace?sign_in=failed"),
        },
        _ => redirect("/workspace?sign_in=failed"),
    };
    response
        .headers_mut()
        .append(header::SET_COOKIE, expired_cookie(PENDING_COOKIE)?);
    Ok(response)
}

async fn logout<Q>(State(central): State<Central<Q>>, headers: HeaderMap) -> Reply {
    let oidc = central
        .workspace_ui
        .and_then(|ui| ui.oidc)
        .ok_or(ApiError::NotFound)?;
    let cookie = oidc.logout(&headers)?;
    Ok((
        StatusCode::NO_CONTENT,
        [
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            (header::SET_COOKIE, cookie),
        ],
    )
        .into_response())
}

async fn home<Q: Queue + Clone>(State(central): State<Central<Q>>) -> Reply {
    central.workspace_ui.ok_or(ApiError::NotFound)?;
    Ok(Redirect::temporary("/workspace").into_response())
}

async fn index<Q: Queue + Clone>(State(central): State<Central<Q>>) -> Reply {
    let ui = central.workspace_ui.ok_or(ApiError::NotFound)?;
    serve(ui, "central.html".into(), "text/html; charset=utf-8").await
}

async fn asset<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(name): Path<String>,
) -> Reply {
    let ui = central.workspace_ui.ok_or(ApiError::NotFound)?;
    if !name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(ApiError::NotFound);
    }
    let mime = match name.rsplit_once('.').map(|(_, ext)| ext) {
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        _ => return Err(ApiError::NotFound),
    };
    serve(ui, format!("assets/{name}"), mime).await
}

async fn serve(ui: WorkspaceUi, file: String, mime: &'static str) -> Reply {
    let bytes = tokio::task::spawn_blocking(move || {
        let file = ui.root.join(file).canonicalize()?;
        if !file.starts_with(ui.root) {
            return Err(std::io::Error::from(std::io::ErrorKind::NotFound));
        }
        fs::read(file)
    })
    .await
    .map_err(|_| ApiError::Storage)?
    .map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            ApiError::NotFound
        } else {
            ApiError::Storage
        }
    })?;
    Ok(([
        (header::CONTENT_TYPE, mime),
        (header::CACHE_CONTROL, "no-store"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::CONTENT_SECURITY_POLICY, "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"),
    ], bytes).into_response())
}

async fn session<Q: Queue + Clone>(State(central): State<Central<Q>>, headers: HeaderMap) -> Reply {
    if central.workspace_access(&headers)? != WorkspaceAccess::Operator {
        return Err(ApiError::Unauthorized);
    }
    Ok((
        StatusCode::NO_CONTENT,
        [(header::CACHE_CONTROL, "no-store")],
    )
        .into_response())
}

#[derive(Deserialize)]
struct ProfileQuery {
    #[serde(default)]
    draft_scope: bool,
}

async fn profile<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Query(query): Query<ProfileQuery>,
    headers: HeaderMap,
) -> Reply {
    let principal = central.workspace_principal(&headers)?;
    let mut profile = principal.public_profile();
    if principal.can_manage_device_grants() {
        profile["canManageDeviceGrants"] = true.into();
    }
    if principal.can_manage_model_settings() {
        profile["canManageModelSettings"] = true.into();
    }
    if query.draft_scope && matches!(principal, WorkspacePrincipal::Account(_))
        && let Some(scope) = browser_draft_scope(&headers)
    {
        profile["draftScope"] = scope.into();
    }
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        axum::Json(profile),
    )
        .into_response())
}
