use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::http::{HeaderMap, HeaderValue, header};
use openidconnect::{
    AccessTokenHash, AdditionalClaims, AuthenticationFlow, AuthorizationCode, ClientId,
    ClientSecret, CsrfToken, EndpointMaybeSet, EndpointNotSet, EndpointSet, IssuerUrl, Nonce,
    OAuth2TokenResponse, PkceCodeChallenge, PkceCodeVerifier, RedirectUrl, Scope, TokenResponse,
    UserInfoClaims,
    core::{CoreClient, CoreGenderClaim, CoreProviderMetadata, CoreResponseType},
};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::{ApiError, StartupError};

pub const PENDING_COOKIE: &str = "__Host-pika-login";
pub const SESSION_COOKIE: &str = "__Host-pika-session";
const LOGIN_SECONDS: u64 = 300;
const SESSION_SECONDS: u64 = 8 * 60 * 60;
const MAX_ENTRIES: usize = 1024;
const CALLBACK: &str = "/v1/operator/oidc/callback";

type ProviderClient = CoreClient<
    EndpointSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointMaybeSet,
    EndpointMaybeSet,
>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Settings {
    issuer: String,
    origin: String,
    client_id: String,
    operator_group: String,
    device_management_group: Option<String>,
    model_management_group: Option<String>,
}

#[derive(Clone)]
pub struct WorkspaceAuth {
    issuer: IssuerUrl,
    origin: String,
    redirect: RedirectUrl,
    client_id: ClientId,
    client_secret: ClientSecret,
    operator_group: String,
    device_management_group: Option<String>,
    model_management_group: Option<String>,
    http: reqwest::Client,
    state: Arc<Mutex<Sessions>>,
}

#[derive(Default)]
struct Sessions {
    pending: HashMap<String, Pending>,
    active: HashMap<[u8; 32], ActiveSession>,
}

struct ActiveSession {
    expires: Instant,
    operator: Arc<OperatorIdentity>,
}

pub(super) struct OperatorIdentity {
    pub key: String,
    pub name: String,
    pub handle: Option<String>,
    pub can_manage_device_grants: bool,
    pub can_manage_model_settings: bool,
}

struct Pending {
    expires: Instant,
    verifier: PkceCodeVerifier,
    nonce: Nonce,
    destination: String,
}

#[derive(Debug, Deserialize, Serialize)]
struct Groups {
    #[serde(default)]
    groups: Vec<String>,
}
impl AdditionalClaims for Groups {}

impl WorkspaceAuth {
    pub fn configure(settings: &str, secret: &str) -> Result<Self, StartupError> {
        let settings: Settings = serde_json::from_str(settings)?;
        let issuer = https_url(&settings.issuer)?;
        let origin = https_url(&settings.origin)?;
        if origin.path() != "/"
            || settings.client_id.trim().is_empty()
            || settings.operator_group.trim().is_empty()
            || secret.trim().is_empty()
        {
            return Err(
                "OIDC requires an HTTPS origin, a client ID, a client secret and an operator group"
                    .into(),
            );
        }
        if settings.device_management_group.as_deref().is_some_and(|group| {
            group.is_empty() || group.trim() != group || group == settings.operator_group.trim()
        }) {
            return Err("OIDC device management requires a distinct, nonempty group".into());
        }
        if settings
            .model_management_group
            .as_deref()
            .is_some_and(|group| {
                group.is_empty()
                    || group.trim() != group
                    || group == settings.operator_group.trim()
                    || Some(group) == settings.device_management_group.as_deref()
            })
        {
            return Err("OIDC model management requires a distinct, nonempty group".into());
        }
        let redirect = RedirectUrl::from_url(origin.join(CALLBACK)?);
        Ok(Self {
            issuer: IssuerUrl::from_url(issuer),
            origin: origin.origin().ascii_serialization(),
            redirect,
            client_id: ClientId::new(settings.client_id),
            client_secret: ClientSecret::new(secret.trim().to_owned()),
            operator_group: settings.operator_group,
            device_management_group: settings.device_management_group,
            model_management_group: settings.model_management_group,
            http: reqwest::Client::builder()
                .https_only(true)
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(8))
                .build()?,
            state: Arc::default(),
        })
    }

    async fn provider(&self) -> Result<ProviderClient, ApiError> {
        let metadata = CoreProviderMetadata::discover_async(self.issuer.clone(), &self.http)
            .await
            .map_err(|_| ApiError::OidcUnavailable)?;
        if metadata.authorization_endpoint().url().scheme() != "https" {
            return Err(ApiError::OidcUnavailable);
        }
        Ok(CoreClient::from_provider_metadata(
            metadata,
            self.client_id.clone(),
            Some(self.client_secret.clone()),
        )
        .set_redirect_uri(self.redirect.clone()))
    }

    pub async fn begin(&self, destination: Option<&str>) -> Result<(Url, HeaderValue), ApiError> {
        let client = self.provider().await?;
        let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
        let (url, state, nonce) = client
            .authorize_url(
                AuthenticationFlow::<CoreResponseType>::AuthorizationCode,
                CsrfToken::new_random,
                Nonce::new_random,
            )
            .add_scope(Scope::new("profile".into()))
            .set_pkce_challenge(challenge)
            .url();
        let now = Instant::now();
        let mut sessions = self.state.lock().map_err(|_| ApiError::Storage)?;
        sessions.pending.retain(|_, value| value.expires > now);
        if sessions.pending.len() >= MAX_ENTRIES {
            return Err(ApiError::OidcUnavailable);
        }
        sessions.pending.insert(
            state.secret().clone(),
            Pending {
                expires: now + Duration::from_secs(LOGIN_SECONDS),
                verifier,
                nonce,
                destination: workspace_path(destination),
            },
        );
        Ok((url, cookie(PENDING_COOKIE, state.secret(), LOGIN_SECONDS)?))
    }

    pub(super) async fn finish(
        &self,
        database: &sqlx::PgPool,
        headers: &HeaderMap,
        state: &str,
        code: String,
    ) -> Result<(String, HeaderValue), ApiError> {
        let (destination, operator) = self.authenticate(headers, state, code).await?;
        crate::workspace::members::register(database, &operator).await?;
        Ok((destination, self.new_session(operator)?))
    }

    async fn authenticate(
        &self,
        headers: &HeaderMap,
        state: &str,
        code: String,
    ) -> Result<(String, OperatorIdentity), ApiError> {
        let pending = self.consume(headers, state)?;
        let client = self.provider().await?;
        let tokens = client
            .exchange_code(AuthorizationCode::new(code))
            .map_err(|_| ApiError::Unauthorized)?
            .set_pkce_verifier(pending.verifier)
            .request_async(&self.http)
            .await
            .map_err(|_| ApiError::Unauthorized)?;
        let token = tokens.id_token().ok_or(ApiError::Unauthorized)?;
        let verifier = client.id_token_verifier();
        let claims = token
            .claims(&verifier, &pending.nonce)
            .map_err(|_| ApiError::Unauthorized)?;
        if let Some(expected) = claims.access_token_hash() {
            let algorithm = token.signing_alg().map_err(|_| ApiError::Unauthorized)?;
            let key = token
                .signing_key(&verifier)
                .map_err(|_| ApiError::Unauthorized)?;
            let hash = AccessTokenHash::from_token(tokens.access_token(), algorithm, key)
                .map_err(|_| ApiError::Unauthorized)?;
            if &hash != expected {
                return Err(ApiError::Unauthorized);
            }
        }
        let user: UserInfoClaims<Groups, CoreGenderClaim> = client
            .user_info(
                tokens.access_token().clone(),
                Some(claims.subject().clone()),
            )
            .map_err(|_| ApiError::Unauthorized)?
            .request_async(&self.http)
            .await
            .map_err(|_| ApiError::Unauthorized)?;
        let groups = &user.additional_claims().groups;
        if !groups.contains(&self.operator_group) {
            return Err(ApiError::Unauthorized);
        }
        let handle = user
            .preferred_username()
            .and_then(|name| display_name(name.as_str()))
            .filter(|name| !name.contains('@'));
        let name = user
            .name()
            .and_then(|name| name.get(None))
            .and_then(|name| display_name(name.as_str()))
            .filter(|name| !name.contains('@'))
            .or_else(|| handle.clone())
            .unwrap_or_else(|| "Workspace member".into());
        let mut key = Sha256::new();
        key.update(self.issuer.as_str());
        key.update([0]);
        key.update(claims.subject().as_str());
        let operator = OperatorIdentity {
            key: hex::encode(key.finalize()),
            name,
            handle,
            can_manage_device_grants: self
                .device_management_group
                .as_ref()
                .is_some_and(|group| groups.contains(group)),
            can_manage_model_settings: self
                .model_management_group
                .as_ref()
                .is_some_and(|group| groups.contains(group)),
        };
        Ok((pending.destination, operator))
    }

    fn consume(&self, headers: &HeaderMap, state: &str) -> Result<Pending, ApiError> {
        if !cookie_value(headers, PENDING_COOKIE)
            .is_some_and(|value| bool::from(value.as_bytes().ct_eq(state.as_bytes())))
        {
            return Err(ApiError::Unauthorized);
        }
        self.state
            .lock()
            .map_err(|_| ApiError::Storage)?
            .pending
            .remove(state)
            .filter(|value| value.expires > Instant::now())
            .ok_or(ApiError::Unauthorized)
    }

    fn new_session(&self, operator: OperatorIdentity) -> Result<HeaderValue, ApiError> {
        let mut token = [0; 32];
        getrandom::fill(&mut token).map_err(|_| ApiError::Storage)?;
        let value = hex::encode(token);
        let digest = crate::digest(&value).ok_or(ApiError::Storage)?;
        let now = Instant::now();
        let mut sessions = self.state.lock().map_err(|_| ApiError::Storage)?;
        sessions.active.retain(|_, session| session.expires > now);
        if sessions.active.len() >= MAX_ENTRIES {
            return Err(ApiError::OidcUnavailable);
        }
        sessions.active.insert(
            digest,
            ActiveSession {
                expires: now + Duration::from_secs(SESSION_SECONDS),
                operator: Arc::new(operator),
            },
        );
        cookie(SESSION_COOKIE, &value, SESSION_SECONDS)
    }

    pub(super) fn operator(&self, headers: &HeaderMap) -> Option<Arc<OperatorIdentity>> {
        let token = session_id(headers)?;
        self.state
            .lock()
            .ok()?
            .active
            .get(&token)
            .filter(|session| session.expires > Instant::now())
            .map(|session| Arc::clone(&session.operator))
    }

    pub fn logout(&self, headers: &HeaderMap) -> Result<HeaderValue, ApiError> {
        if !self.same_origin(headers) {
            return Err(ApiError::Unauthorized);
        }
        if let Some(token) = session_id(headers) {
            self.state
                .lock()
                .map_err(|_| ApiError::Storage)?
                .active
                .remove(&token);
        }
        expired_cookie(SESSION_COOKIE)
    }

    pub fn same_origin(&self, headers: &HeaderMap) -> bool {
        let mut origins = headers.get_all(header::ORIGIN).iter();
        origins
            .next()
            .is_some_and(|origin| origin == self.origin.as_str())
            && origins.next().is_none()
    }
}

fn display_name(value: &str) -> Option<String> {
    let clean: String = value
        .trim()
        .chars()
        .filter(|character| !character.is_control())
        .take(120)
        .collect();
    let clean = clean.trim();
    (!clean.is_empty()).then(|| clean.to_owned())
}

fn https_url(value: &str) -> Result<Url, StartupError> {
    let url = Url::parse(value)?;
    if url.scheme() != "https"
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "OIDC URLs must use HTTPS and omit user information, query and fragment".into(),
        );
    }
    Ok(url)
}

fn workspace_path(path: Option<&str>) -> String {
    path.filter(|path| {
        path.len() <= 2048
            && !path.contains(['\\', '#'])
            && (*path == "/workspace" || path.starts_with("/workspace/"))
            && path.parse::<axum::http::Uri>().is_ok()
    })
    .unwrap_or("/workspace")
    .to_owned()
}

fn cookie_value<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut matches = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|part| part.trim().split_once('='))
        .filter_map(|(key, value)| (key == name).then_some(value));
    matches.next().filter(|_| matches.next().is_none())
}

fn session_id(headers: &HeaderMap) -> Option<[u8; 32]> {
    crate::digest(cookie_value(headers, SESSION_COOKIE)?)
}

pub(super) fn browser_draft_scope(headers: &HeaderMap) -> Option<String> {
    let mut digest = Sha256::new();
    digest.update(b"pika-pi.browser-drafts.v1");
    digest.update(session_id(headers)?);
    Some(hex::encode(digest.finalize()))
}

fn cookie(name: &str, value: &str, seconds: u64) -> Result<HeaderValue, ApiError> {
    HeaderValue::from_str(&format!(
        "{name}={value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age={seconds}"
    ))
    .map_err(|_| ApiError::Storage)
}

pub fn expired_cookie(name: &str) -> Result<HeaderValue, ApiError> {
    cookie(name, "", 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Json, Router,
        body::Bytes,
        routing::{get, post},
    };
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use openidconnect::{
        PrivateSigningKey,
        core::{CoreHmacKey, CoreJwsSigningAlgorithm},
    };
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use tokio::net::TcpListener;

    const SECRET: &str = "fixture-secret-for-oidc-verification";
    const ORIGIN: &str = "https://workspace.example";

    #[tokio::test]
    async fn signed_login_binds_cookie_pkce_nonce_subject_and_group() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let issuer = format!("http://{}", listener.local_addr().unwrap());
        let metadata = json!({
            "issuer": issuer, "authorization_endpoint": "https://login.example/authorize",
            "token_endpoint": format!("{issuer}/token"), "jwks_uri": format!("{issuer}/jwks"),
            "userinfo_endpoint": format!("{issuer}/userinfo"), "response_types_supported": ["code"],
            "subject_types_supported": ["public"], "id_token_signing_alg_values_supported": ["HS256"]
        });
        let token_issuer = issuer.clone();
        let server = tokio::spawn(async move {
            axum::serve(listener, Router::new()
                .route("/.well-known/openid-configuration", get(move || async move { Json(metadata) }))
                .route("/jwks", get(|| async { Json(json!({"keys": []})) }))
                .route("/token", post(move |body: Bytes| {
                    let issuer = token_issuer.clone();
                    async move {
                        let body = std::str::from_utf8(&body).unwrap();
                        let url = Url::parse(&format!("http://fixture/?{body}")).unwrap();
                        let form: HashMap<_, _> = url.query_pairs().into_owned().collect();
                        let code: Vec<_> = form["code"].split('.').collect();
                        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&form["code_verifier"]));
                        assert_eq!(challenge, code[0]);
                        assert_eq!(form["redirect_uri"], format!("{ORIGIN}{CALLBACK}"));
                        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
                        let claims = json!({"iss":issuer, "aud":"pika", "sub":"alice",
                            "iat":now, "exp":now+60, "nonce":code[1]});
                        let head = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256"}"#);
                        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap());
                        let message = format!("{head}.{payload}");
                        let key = CoreHmacKey::new(if code[2] == "bad-signature" { b"wrong".as_slice() } else { SECRET.as_bytes() });
                        let signature = URL_SAFE_NO_PAD.encode(key.sign(&CoreJwsSigningAlgorithm::HmacSha256, message.as_bytes()).unwrap());
                        Json(json!({"id_token":format!("{message}.{signature}"),"access_token":code[2],"token_type":"Bearer"}))
                    }
                }))
                .route("/userinfo", get(|headers: HeaderMap| async move {
                    let token = headers[header::AUTHORIZATION].to_str().unwrap();
                    let subject = if token == "Bearer wrong-subject" { "mallory" } else { "alice" };
                    let groups = match token {
                        "Bearer no-group" => vec!["Visitors"],
                        "Bearer manager-without-operator" => vec!["Pika Pi Device Managers"],
                        "Bearer allowed-manager" => vec!["Pika Pi Operators", "Pika Pi Device Managers"],
                        "Bearer allowed-model-manager" => vec!["Pika Pi Operators", "Pika Pi Model Managers"],
                        "Bearer model-manager-without-operator" => vec!["Pika Pi Model Managers"],
                        _ => vec!["Pika Pi Operators"],
                    };
                    let mut user = json!({"sub":subject,"groups":groups,"preferred_username":"alice"});
                    if token != "Bearer allowed-username" {
                        user["name"] = json!("  Alice Example  ");
                    }
                    if token == "Bearer allowed-email-username" {
                        user["preferred_username"] = json!("alice@example.org");
                        user["name"] = json!("alice@example.org");
                    }
                    Json(user)
                }))).await.unwrap()
        });
        let mut auth = WorkspaceAuth::configure(
            &json!({
                "issuer": "https://login.example", "origin": ORIGIN, "clientId": "pika",
                "operatorGroup": "Pika Pi Operators", "deviceManagementGroup": "Pika Pi Device Managers",
                "modelManagementGroup": "Pika Pi Model Managers"
            })
            .to_string(),
            SECRET,
        )
        .unwrap();
        auth.issuer = IssuerUrl::new(issuer).unwrap();
        auth.http = reqwest::Client::new();

        let mut account_key = None;
        for case in [
            "allowed",
            "allowed-username",
            "allowed-email-username",
            "allowed-manager",
            "allowed-model-manager",
            "no-group",
            "manager-without-operator",
            "model-manager-without-operator",
            "wrong-subject",
            "bad-signature",
            "wrong-nonce",
        ] {
            let (location, pending) = auth.begin(Some("/workspace/project/issue")).await.unwrap();
            let fields: HashMap<_, _> = location.query_pairs().into_owned().collect();
            assert_eq!(fields["code_challenge_method"], "S256");
            let mut headers = HeaderMap::new();
            headers.insert(
                header::COOKIE,
                pending
                    .to_str()
                    .unwrap()
                    .split(';')
                    .next()
                    .unwrap()
                    .parse()
                    .unwrap(),
            );
            let nonce = if case == "wrong-nonce" {
                "another-login"
            } else {
                &fields["nonce"]
            };
            let code = format!("{}.{}.{}", fields["code_challenge"], nonce, case);
            assert!(
                auth.authenticate(&headers, "different-state", code.clone())
                    .await
                    .is_err()
            );
            let result = auth.authenticate(&headers, &fields["state"], code.clone()).await;
            assert!(auth.authenticate(&headers, &fields["state"], code).await.is_err());
            if !case.starts_with("allowed") {
                assert!(result.is_err(), "{case}");
                continue;
            }
            let (path, operator) = result.unwrap();
            assert_eq!(
                operator.handle.as_deref(),
                (case != "allowed-email-username").then_some("alice")
            );
            let session = auth.new_session(operator).unwrap();
            assert_eq!(path, "/workspace/project/issue");
            let value = session.to_str().unwrap();
            assert!(value.contains("Path=/; Secure; HttpOnly; SameSite=Lax"));
            headers.insert(
                header::COOKIE,
                value.split(';').next().unwrap().parse().unwrap(),
            );
            let actor = auth.operator(&headers).unwrap();
            let expected = match case {
                "allowed-username" => "alice",
                "allowed-email-username" => "Workspace member",
                _ => "Alice Example",
            };
            assert_eq!(actor.name, expected);
            assert_eq!(actor.can_manage_device_grants, case == "allowed-manager");
            assert_eq!(
                actor.can_manage_model_settings,
                case == "allowed-model-manager"
            );
            if let Some(key) = &account_key {
                assert_eq!(&actor.key, key);
            } else {
                account_key = Some(actor.key.clone());
            }
            headers.insert(header::ORIGIN, "https://another.example".parse().unwrap());
            assert!(auth.logout(&headers).is_err());
            assert!(auth.operator(&headers).is_some());
            headers.insert(header::ORIGIN, ORIGIN.parse().unwrap());
            assert!(
                auth.logout(&headers)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .ends_with("Max-Age=0")
            );
            assert!(auth.operator(&headers).is_none());
        }
        server.abort();
    }

    #[tokio::test]
    #[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
    async fn workspace_activity_attributes_cookie_sessions_without_exposing_account_keys() {
        use axum::{
            body::Body,
            http::{Request, StatusCode},
        };
        use http_body_util::BodyExt;
        use tower::ServiceExt;

        let url = std::env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
        let admin = "a".repeat(64);
        let auth = WorkspaceAuth::configure(
            &json!({"issuer":"https://login.example","origin":ORIGIN,"clientId":"pika",
                "operatorGroup":"Pika Pi Operators"})
            .to_string(),
            SECRET,
        )
        .unwrap();
        let assets =
            std::env::temp_dir().join(format!("pika-identity-assets-{}", std::process::id()));
        std::fs::create_dir_all(&assets).unwrap();
        std::fs::write(assets.join("central.html"), "<title>Workspace</title>").unwrap();
        let mut service = crate::Central::connect(&url, &admin, Duration::from_secs(30))
            .await
            .unwrap();
        service.workspace_ui = Some(
            crate::workspace_ui::WorkspaceUi::open(&assets, None, Some(auth.clone())).unwrap(),
        );
        let pool = service.reviews.pool().clone();
        let app = service.router();
        let alice_identity = OperatorIdentity {
            name: "Alice Example".into(),
            key: "alice-key".into(),
            handle: Some("alice".into()),
            can_manage_device_grants: false,
            can_manage_model_settings: false,
        };
        let bob_identity = OperatorIdentity {
            name: "Bob Example".into(),
            key: "bob-key".into(),
            handle: Some("bclark".into()),
            can_manage_device_grants: false,
            can_manage_model_settings: false,
        };
        for identity in [&alice_identity, &bob_identity] {
            crate::workspace::members::register(&pool, identity).await.unwrap();
        }
        let alice = auth.new_session(alice_identity).unwrap();
        let bob = auth.new_session(bob_identity).unwrap();
        let issue = "/v1/projects/identity/issues/shared";
        let activity = format!("{issue}/activity");
        let comments = format!("{issue}/comments");
        let cookie_value = |cookie: &HeaderValue| {
            cookie.to_str().unwrap().split(';').next().unwrap().to_owned()
        };
        let request = |method: &str, path: &str, cookie: &HeaderValue, body: serde_json::Value| {
            let app = app.clone();
            let request = Request::builder()
                .method(method)
                .uri(path)
                .header(header::COOKIE, cookie_value(cookie))
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::ORIGIN, ORIGIN)
                .body(Body::from(body.to_string()))
                .unwrap();
            async move {
                let response = app.oneshot(request).await.unwrap();
                let status = response.status();
                let bytes = response.into_body().collect().await.unwrap().to_bytes();
                let body: serde_json::Value = if bytes.is_empty() {
                    json!(null)
                } else {
                    serde_json::from_slice(&bytes).unwrap()
                };
                assert!(
                    status.is_success() || status == StatusCode::CONFLICT,
                    "{status}: {body}"
                );
                (status, body)
            }
        };
        let (_, profile) = request("GET", "/v1/operator/profile", &alice, json!(null)).await;
        assert_eq!(profile, json!({"kind":"account","name":"Alice Example"}));
        let draft_profile = "/v1/operator/profile?draft_scope=true";
        let (_, first) = request("GET", draft_profile, &alice, json!(null)).await;
        let (_, same) = request("GET", draft_profile, &alice, json!(null)).await;
        let (_, other) = request("GET", draft_profile, &bob, json!(null)).await;
        assert_eq!(first["draftScope"], same["draftScope"]);
        assert_ne!(first["draftScope"], other["draftScope"]);
        let scope = first["draftScope"].as_str().unwrap();
        assert_eq!(scope.len(), 64);
        assert!(!alice.to_str().unwrap().contains(scope));
        let with_token = Request::get(draft_profile)
            .header(header::AUTHORIZATION, format!("Bearer {admin}"))
            .header(header::COOKIE, cookie_value(&alice))
            .body(Body::empty()).unwrap();
        let response = app.clone().oneshot(with_token).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&body).unwrap(), json!({"kind":"administrator_token","canManageDeviceGrants":true,"canManageModelSettings":true}));
        let members = "/v1/workspace/members";
        let (_, directory) = request("GET", members, &alice, json!(null)).await;
        let alice_member = &directory["members"][0];
        let alice_id = alice_member["id"].as_str().unwrap();
        assert_eq!(alice_member, &json!({"id":alice_id,"name":"Alice Example","handle":"alice","isMe":true}));
        let bob_member = &directory["members"][1];
        let bob_id = bob_member["id"].as_str().unwrap();
        assert_eq!(bob_member, &json!({"id":bob_id,"name":"Bob Example","handle":"bclark","isMe":false}));
        assert!(!directory.to_string().contains("-key"));
        let (_, search) = request("GET", &format!("{members}?q=BClark"), &alice, json!(null)).await;
        assert_eq!(search, json!({"members":[bob_member]}));
        let token_directory = Request::get(members)
            .header(header::AUTHORIZATION, format!("Bearer {admin}"))
            .body(Body::empty())
            .unwrap();
        assert_eq!(app.clone().oneshot(token_directory).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        request(
            "PUT",
            "/v1/projects/identity",
            &alice,
            json!({"name":"Identity"}),
        )
        .await;
        let views = "/v1/projects/identity/saved-views";
        let input = json!({"name":" Needs triage ","mode":"board","filters":{"q":"  docs ","status":"todo","blocked":false,"due":"overdue","assignee":"me","sort":"priority"}});
        let (status, saved) = request("POST", views, &alice, input.clone()).await;
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(saved["name"], "Needs triage");
        assert_eq!(
            saved["filters"],
            json!({"q":"docs","status":"todo","blocked":false,"due":"overdue","assignee":"me","sort":"priority"})
        );
        assert_eq!(
            request("POST", views, &alice, input).await,
            (StatusCode::OK, saved.clone())
        );
        let conflict = json!({"name":"needs triage","mode":"list","filters":{}});
        assert_eq!(
            request("POST", views, &alice, conflict).await.0,
            StatusCode::CONFLICT
        );
        assert_eq!(request("GET", views, &bob, json!(null)).await.1, json!([]));
        let saved_path = format!("{views}/{}", saved["id"].as_str().unwrap());
        assert_eq!(
            request("DELETE", &saved_path, &bob, json!(null)).await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            request("GET", views, &alice, json!(null)).await.1,
            json!([saved])
        );
        assert_eq!(
            request("DELETE", &saved_path, &alice, json!(null)).await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            request("GET", views, &alice, json!(null)).await.1,
            json!([])
        );
        let history = Request::get(views)
            .header(header::AUTHORIZATION, format!("Bearer {admin}"))
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            app.clone().oneshot(history).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        let manager = auth
            .new_session(OperatorIdentity {
                name: "Device Manager".into(),
                key: "device-manager-key".into(),
                handle: None,
                can_manage_device_grants: true,
                can_manage_model_settings: false,
            })
            .unwrap();
        let (_, profile) = request("GET", "/v1/operator/profile", &manager, json!(null)).await;
        assert_eq!(
            profile,
            json!({"kind":"account","name":"Device Manager","canManageDeviceGrants":true})
        );
        let device = "/v1/admin/devices/identity-device";
        let grant = json!({
            "enrollment_token":"c".repeat(64), "projects":["identity"],
            "profiles":["correctness"], "capacity":1
        });
        let model_manager = auth
            .new_session(OperatorIdentity {
                name: "Model Manager".into(),
                key: "model-manager-key".into(),
                handle: None,
                can_manage_device_grants: false,
                can_manage_model_settings: true,
            })
            .unwrap();
        let (_, profile) = request("GET", "/v1/operator/profile", &model_manager, json!(null)).await;
        assert_eq!(
            profile,
            json!({"kind":"account","name":"Model Manager","canManageModelSettings":true})
        );
        let budget = "/v1/projects/identity/budget";
        let model_rates = "/v1/admin/model-rates";
        let rate = json!({"provider":"fixture","model":"model","version":"v1",
            "nanoUsdPerToken":{"input":1,"output":2,"cacheRead":0,"cacheWrite":0}});
        let limit = json!({"limitNanoUsd":1000000});
        let assert_denied =
            |method: &str, path: &str, session: &HeaderValue, origin: &str, body: &serde_json::Value| {
                let app = app.clone();
                let request = Request::builder()
                    .method(method)
                    .uri(path)
                    .header(header::COOKIE, cookie_value(session))
                    .header(header::ORIGIN, origin)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap();
                async move {
                    assert_eq!(
                        app.oneshot(request).await.unwrap().status(),
                        StatusCode::UNAUTHORIZED
                    );
                }
            };
        let executor_grant = "/v1/projects/identity/executor/grant";
        let executor_request =
            json!({"executorId":"workspace-executor","token":format!("pxe_{}", "9".repeat(64))});
        for session in [&alice, &model_manager] {
            assert_denied("PUT", executor_grant, session, ORIGIN, &executor_request).await;
        }
        assert_denied(
            "PUT",
            executor_grant,
            &manager,
            "https://another.example",
            &executor_request,
        )
        .await;
        assert_eq!(
            request("PUT", executor_grant, &manager, executor_request)
                .await
                .0,
            StatusCode::CREATED
        );
        assert_eq!(
            request("GET", executor_grant, &alice, json!(null)).await.1,
            json!({"executorId":"workspace-executor","version":1,"canReplaceToken":true})
        );
        for (path, body) in [(budget, &limit), (model_rates, &rate)] {
            for session in [&alice, &manager] {
                assert_denied("PUT", path, session, ORIGIN, body).await;
            }
            assert_denied("PUT", path, &model_manager, "https://another.example", body).await;
            assert_eq!(
                request("PUT", path, &model_manager, body.clone()).await.0,
                StatusCode::NO_CONTENT
            );
        }
        for session in [&alice, &manager] {
            assert_denied("GET", model_rates, session, ORIGIN, &json!(null)).await;
        }
        sqlx::query(
            "INSERT INTO pika_model_rates (provider, model, version, rates)
             SELECT 'catalog', 'model-' || lpad(n::text, 2, '0'), 'v1',
                    '{\"input\":7,\"output\":9,\"cacheRead\":1,\"cacheWrite\":0}'::jsonb
             FROM generate_series(0,50) n",
        )
        .execute(&pool)
        .await
        .unwrap();
        let page_url = format!("{model_rates}?q=CATALOG");
        let (_, page) = request("GET", &page_url, &model_manager, json!(null)).await;
        assert_eq!(page["rates"].as_array().unwrap().len(), 50);
        assert_eq!(page["rates"][0]["model"], "model-00");
        assert_eq!(page["rates"][0]["nanoUsdPerToken"]["input"], 7);
        let mut next_url = Url::parse(&format!("{ORIGIN}{page_url}")).unwrap();
        next_url.query_pairs_mut()
            .append_pair("after", &page["nextCursor"].to_string());
        let next_path = format!("{}?{}", next_url.path(), next_url.query().unwrap());
        let (_, page) = request("GET", &next_path, &model_manager, json!(null)).await;
        assert_eq!(page["rates"].as_array().unwrap().len(), 1);
        assert_eq!(page["rates"][0]["model"], "model-50");
        assert!(page["nextCursor"].is_null());
        sqlx::query(
            "INSERT INTO pika_model_rates (provider, model, version, rates)
             SELECT 'catalog-extra', model, version, rates FROM pika_model_rates
             WHERE provider='catalog' AND model='model-00'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let options = "/v1/projects/identity/model-rate-options";
        let filtered = format!("{options}?provider=catalog&q=model-");
        let (status, first) = request("GET", &filtered, &manager, json!(null)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(first["rates"].as_array().unwrap().len(), 50);
        assert_eq!(
            first["rates"][0],
            json!({"provider":"catalog","model":"model-00","version":"v1"})
        );
        let mut next = Url::parse(&format!("{ORIGIN}{filtered}")).unwrap();
        next.query_pairs_mut()
            .append_pair("after", &first["nextCursor"].to_string());
        let path = |url: &Url| format!("{}?{}", url.path(), url.query().unwrap());
        let (status, last) = request("GET", &path(&next), &alice, json!(null)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            last,
            json!({"rates":[{"provider":"catalog","model":"model-50","version":"v1"}],"nextCursor":null})
        );
        next.set_query(None);
        next.query_pairs_mut()
            .append_pair("provider", "catalog-extra")
            .append_pair("after", &first["nextCursor"].to_string());
        for (uri, expected) in [
            (path(&next), StatusCode::BAD_REQUEST),
            ("/v1/projects/missing/model-rate-options".into(), StatusCode::NOT_FOUND),
        ] {
            let request = Request::get(uri)
                .header(header::COOKIE, cookie_value(&alice))
                .body(Body::empty())
                .unwrap();
            assert_eq!(app.clone().oneshot(request).await.unwrap().status(), expected);
        }
        assert_eq!(
            app.clone()
                .oneshot(Request::get(options).body(Body::empty()).unwrap())
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED,
        );
        let reservation = "/v1/projects/identity/model-requests/one/reservation";
        let estimate = json!({"run":"one","provider":"fixture","model":"model","version":"v1",
            "estimate":{"input":1,"output":2,"cacheRead":0,"cacheWrite":0}});
        assert_denied("PUT", reservation, &model_manager, ORIGIN, &estimate).await;
        assert_denied("PUT", device, &model_manager, ORIGIN, &grant).await;
        assert_denied("PUT", device, &alice, ORIGIN, &grant).await;
        assert_denied("PUT", device, &manager, "https://another.example", &grant).await;
        assert_eq!(request("PUT", device, &manager, grant).await.0, StatusCode::CREATED);
        let inventory_path = "/v1/projects/identity/devices";
        let (_, inventory) = request("GET", inventory_path, &alice, json!(null)).await;
        let version = inventory["devices"][0]["grantVersion"].as_i64().unwrap();
        let rotate = format!("{device}/grants/{version}/enrollment-token");
        let replacement = "d".repeat(64);
        let rotation = json!({"enrollment_token": replacement});
        assert_denied("PUT", &rotate, &alice, ORIGIN, &rotation).await;
        assert_denied("PUT", &rotate, &manager, "https://another.example", &rotation).await;
        for _ in 0..2 {
            assert_eq!(
                request("PUT", &rotate, &manager, rotation.clone()).await.0,
                StatusCode::NO_CONTENT
            );
        }
        let stale_rotation = Request::put(&rotate)
            .header(header::COOKIE, cookie_value(&manager))
            .header(header::ORIGIN, ORIGIN)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({"enrollment_token":"e".repeat(64)}).to_string()))
            .unwrap();
        assert_eq!(
            app.clone().oneshot(stale_rotation).await.unwrap().status(),
            StatusCode::PRECONDITION_FAILED
        );
        let (_, updated) = request("GET", inventory_path, &alice, json!(null)).await;
        let mut expected = inventory.clone();
        expected["devices"][0]["grantVersion"] = json!(version + 1);
        assert_eq!(updated, expected);
        let version = version + 1;
        let next_rotation = format!("{device}/grants/{version}/enrollment-token");
        assert_eq!(
            request("PUT", &next_rotation, &manager, json!({"enrollment_token":"c".repeat(64)})).await.0,
            StatusCode::CONFLICT
        );
        for (token, status) in [
            ("c".repeat(64), StatusCode::UNAUTHORIZED),
            (replacement, StatusCode::NO_CONTENT),
        ] {
            let enrollment = Request::post("/v1/devices/identity-device/enroll")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({"credential":"f".repeat(64)}).to_string()))
                .unwrap();
            assert_eq!(app.clone().oneshot(enrollment).await.unwrap().status(), status);
        }
        assert_eq!(
            request("PUT", &next_rotation, &manager, json!({"enrollment_token":"e".repeat(64)})).await.0,
            StatusCode::CONFLICT
        );
        let unversioned = Request::builder()
            .method("DELETE")
            .uri(device)
            .header(header::COOKIE, cookie_value(&manager))
            .header(header::ORIGIN, ORIGIN)
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            app.clone().oneshot(unversioned).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            request("DELETE", &format!("{device}/grants/{version}"), &manager, json!(null)).await.0,
            StatusCode::NO_CONTENT
        );
        let (_, inventory) = request("GET", inventory_path, &alice, json!(null)).await;
        assert_eq!(inventory["devices"][0]["status"], "revoked");
        let (_, created) = request(
            "PUT",
            issue,
            &alice,
            json!({"title":"A shared issue","description":"Test identity","criteria":""}),
        )
        .await;
        assert!(created.get("created_by").is_none());
        request(
            "PATCH",
            issue,
            &bob,
            json!({"version":1,"title":"A shared issue","description":"Edited","criteria":""}),
        )
        .await;
        let note =
            json!({"id":"note","body":"Comment","author":{"kind":"account","name":"Forged name"}});
        let (_, written) = request("POST", &comments, &alice, note.clone()).await;
        assert!(written.get("author").is_none());
        assert_eq!(
            request("POST", &comments, &bob, note).await.0,
            StatusCode::OK
        );
        let comment_path = format!("{comments}/note");
        let edit = json!({"body":"A corrected claim","revision":1});
        let denied = Request::patch(&comment_path)
            .header(header::COOKIE, cookie_value(&bob))
            .header(header::ORIGIN, ORIGIN)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(edit.to_string()))
            .unwrap();
        assert_eq!(
            app.clone().oneshot(denied).await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
        for _ in 0..2 {
            assert_eq!(
                request("PATCH", &comment_path, &alice, edit.clone()).await.0,
                StatusCode::NO_CONTENT
            );
        }
        assert_eq!(
            request("PATCH", &comment_path, &alice, json!({"body":"A stale edit","revision":1})).await.0,
            StatusCode::CONFLICT
        );
        let (status, replayed) = request("POST", &comments, &alice, json!({"id":"note","body":"Comment"})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(replayed["body"], "A corrected claim");
        assert_eq!(replayed["revision"], 2);
        assert!(replayed.get("body_sha256").is_none());
        let (_, owned) = request("GET", &activity, &alice, json!(null)).await;
        let comment = owned["events"].as_array().unwrap().iter()
            .find(|event| event["kind"] == "comment").unwrap();
        assert_eq!(comment["commentId"], "note");
        assert_eq!(comment["canEdit"], true);
        assert!(comment["editedAt"].is_string());

        sqlx::query("UPDATE pika_issues SET status='done',version=version+1,updated_at=clock_timestamp() WHERE project_id='identity' AND id='shared'")
            .execute(&pool).await.unwrap();
        let (_, result) = request("GET", &activity, &bob, json!(null)).await;
        let events = result["events"].as_array().unwrap();
        assert_eq!(events.len(), 4);
        assert!(events[0]["author"].is_null());
        assert_eq!(
            events[1]["author"],
            json!({"kind":"account","name":"Alice Example"})
        );
        assert_eq!(events[1]["body"], "A corrected claim");
        assert_eq!(events[1]["canEdit"], false);
        assert_eq!(
            events[2]["author"],
            json!({"kind":"account","name":"Bob Example"})
        );
        assert_eq!(
            events[3]["author"],
            json!({"kind":"account","name":"Alice Example"})
        );
        assert!(!result.to_string().contains("accountKey"));
        let key: String = sqlx::query_scalar("SELECT author->>'accountKey' FROM pika_issue_comments WHERE project_id='identity' AND issue_id='shared'")
            .fetch_one(&pool).await.unwrap();
        assert_eq!(key, "alice-key");

        let assignee = format!("{issue}/assignee");
        let (_, claimed) = request("PUT", &assignee, &alice, json!(null)).await;
        assert_eq!(
            claimed,
            json!({"assigneeId":alice_id,"assigneeName":"Alice Example","assignedToMe":true,"canAssign":true,"version":1})
        );
        assert_eq!(
            request("PUT", &assignee, &alice, json!(null)).await.1,
            claimed
        );
        for method in ["PUT", "DELETE"] {
            assert_eq!(
                request(method, &assignee, &bob, json!(null)).await.0,
                StatusCode::CONFLICT
            );
        }
        let (_, detail) = request("GET", issue, &bob, json!(null)).await;
        assert_eq!(detail["version"], 3);
        assert_eq!(detail["assignment"]["assigneeName"], "Alice Example");
        assert_eq!(detail["assignment"]["assignedToMe"], false);
        let (_, project_issues) =
            request("GET", "/v1/projects/identity/issues", &bob, json!(null)).await;
        assert_eq!(project_issues[0]["assigneeName"], "Alice Example");
        assert!(!project_issues.to_string().contains("alice-key"));
        let project_list = "/v1/projects/identity/issues";
        for (filter, actor, expected) in [
            ("me", &alice, true),
            ("me", &bob, false),
            ("assigned", &bob, true),
            ("unassigned", &bob, false),
        ] {
            let (_, filtered) = request(
                "GET", &format!("{project_list}?assignee={filter}"), actor, json!(null),
            ).await;
            assert_eq!(filtered, if expected { project_issues.clone() } else { json!([]) });
        }
        let token_filter = Request::get(format!("{project_list}?assignee=me"))
            .header(header::AUTHORIZATION, format!("Bearer {admin}"))
            .body(Body::empty()).unwrap();
        assert_eq!(
            app.clone().oneshot(token_filter).await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );

        request("PUT", "/v1/projects/other", &bob, json!({"name":"Other"})).await;
        let other = "/v1/projects/other/issues/shared";
        request(
            "PUT",
            other,
            &alice,
            json!({"title":"Open issue","description":"Across projects","criteria":""}),
        )
        .await;
        request("PUT", &format!("{other}/assignee"), &alice, json!(null)).await;
        let my_issues = "/v1/workspace/my-issues";
        let (_, open) = request("GET", my_issues, &alice, json!(null)).await;
        assert_eq!(open["issues"].as_array().unwrap().len(), 1);
        assert_eq!(open["issues"][0]["projectId"], "other");
        let (_, all) = request(
            "GET",
            &format!("{my_issues}?include_closed=true"),
            &alice,
            json!(null),
        )
        .await;
        assert_eq!(all["issues"].as_array().unwrap().len(), 2);
        assert_eq!(all["issues"][0]["status"], "done");
        let (_, bob_issues) = request(
            "GET",
            &format!("{my_issues}?include_closed=true"),
            &bob,
            json!(null),
        )
        .await;
        assert_eq!(bob_issues["issues"], json!([]));

        let (_, released) = request("DELETE", &assignee, &alice, json!(null)).await;
        assert!(released["assigneeName"].is_null());
        let (_, unassigned) = request("GET", &format!("{project_list}?assignee=unassigned"), &bob, json!(null)).await;
        assert_eq!(unassigned[0]["id"], "shared");
        assert_eq!(
            request("DELETE", &assignee, &alice, json!(null)).await.1,
            released
        );
        let (_, history) = request("GET", &activity, &alice, json!(null)).await;
        let assignments = history["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|event| event["kind"] == "assignment")
            .collect::<Vec<_>>();
        assert_eq!(assignments.len(), 2);
        assert_eq!(assignments[0]["assigned"], false);
        assert_eq!(assignments[1]["assigned"], true);

        let (alice_claim, bob_claim) = tokio::join!(
            request("PUT", &assignee, &alice, json!(null)),
            request("PUT", &assignee, &bob, json!(null)),
        );
        assert!(
            (alice_claim.0 == StatusCode::OK && bob_claim.0 == StatusCode::CONFLICT)
                || (bob_claim.0 == StatusCode::OK && alice_claim.0 == StatusCode::CONFLICT)
        );
        sqlx::query(
            "INSERT INTO pika_issues(project_id,id,title,description,criteria)
             SELECT 'other','item-'||lpad(n::text,3,'0'),'Pagination fixture','Open issue','' FROM generate_series(1,51) n",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO pika_issue_assignments(project_id,issue_id,account_key,assignee_name)
             SELECT project_id,id,'alice-key','Alice Example' FROM pika_issues
             WHERE project_id='other' AND id LIKE 'item-%'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let (_, first_page) = request("GET", my_issues, &alice, json!(null)).await;
        assert_eq!(first_page["issues"].as_array().unwrap().len(), 50);
        let cursor = first_page["nextCursor"].as_str().unwrap();
        assert_eq!(cursor, "other/item-050");
        let (_, next_page) = request(
            "GET",
            &format!("{my_issues}?after={cursor}"),
            &alice,
            json!(null),
        )
        .await;
        assert_eq!(next_page["issues"].as_array().unwrap().len(), 2);
        assert_eq!(next_page["issues"][0]["id"], "item-051");
        assert!(next_page["nextCursor"].is_null());
        exercise_notifications(&app, &pool, &alice, &bob).await;
        let predecessor = "/v1/projects/identity/issues/portfolio-predecessor";
        request(
            "PUT",
            predecessor,
            &bob,
            json!({"title":"Prepare assigned work","description":"Open dependency","criteria":"","status":"todo"}),
        )
        .await;
        let relation = format!("{predecessor}/relations/blocks/other/item-051");
        assert_eq!(
            request("PUT", &relation, &bob, json!(null)).await.0,
            StatusCode::NO_CONTENT
        );
        let blocked_path = format!("{my_issues}?blocked=true");
        let (_, blocked) = request("GET", &blocked_path, &alice, json!(null)).await;
        assert!(blocked["nextCursor"].is_null());
        assert_eq!(blocked["issues"].as_array().unwrap().len(), 1);
        assert_eq!(blocked["issues"][0]["id"], "item-051");
        assert_eq!(blocked["issues"][0]["openBlockerCount"], 1);
        let (_, other_account) = request("GET", &blocked_path, &bob, json!(null)).await;
        assert_eq!(other_account["issues"], json!([]));
        let ready_path = format!("{my_issues}?blocked=false&after=other/item-050");
        let (_, ready) = request("GET", &ready_path, &alice, json!(null)).await;
        assert_eq!(ready["issues"].as_array().unwrap().len(), 1);
        assert_eq!(ready["issues"][0]["id"], "shared");
        request(
            "PATCH",
            predecessor,
            &bob,
            json!({"version":1,"title":"Prepare assigned work","description":"Dependency complete","criteria":"","status":"done"}),
        )
        .await;
        let (_, blocked) = request("GET", &blocked_path, &alice, json!(null)).await;
        assert_eq!(blocked["issues"], json!([]));
        let (_, ready) = request("GET", &ready_path, &alice, json!(null)).await;
        assert_eq!(ready["issues"][0]["id"], "item-051");
        assert_eq!(ready["issues"][0]["openBlockerCount"], 0);
        let link = format!("{issue}/relations/related/other/shared");
        assert_eq!(
            request("PUT", &link, &alice, json!(null)).await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            request("DELETE", &link, &bob, json!(null)).await.0,
            StatusCode::NO_CONTENT
        );
        let (_, links) = request(
            "GET",
            &format!("{activity}?kind=relation"),
            &alice,
            json!(null),
        )
        .await;
        assert_eq!(links["events"].as_array().unwrap().len(), 2);
        assert_eq!(
            links["events"][0]["author"],
            json!({"kind":"account","name":"Bob Example"})
        );
        assert_eq!(
            links["events"][1]["author"],
            json!({"kind":"account","name":"Alice Example"})
        );
        assert!(!links.to_string().contains("accountKey"));
        let archive_path = format!("{other}/archive");
        let (_, archive) = request(
            "PUT",
            &archive_path,
            &alice,
            json!({"version":1,"archived":true}),
        )
        .await;
        assert_eq!(archive["version"], 2);
        let (_, assigned) = request("GET", &ready_path, &alice, json!(null)).await;
        assert_eq!(assigned["issues"].as_array().unwrap().len(), 1);
        assert_eq!(assigned["issues"][0]["id"], "item-051");
        let (_, archived_history) = request(
            "GET",
            &format!("{other}/activity"),
            &alice,
            json!(null),
        )
        .await;
        assert_eq!(archived_history["events"][0]["changes"], json!({"archived":true}));
        assert_eq!(
            archived_history["events"][0]["author"],
            json!({"kind":"account","name":"Alice Example"})
        );
        assert!(!archived_history.to_string().contains("accountKey"));
        request(
            "PUT",
            &archive_path,
            &alice,
            json!({"version":2,"archived":false}),
        )
        .await;
        let (_, restored) = request("GET", &ready_path, &alice, json!(null)).await;
        assert_eq!(restored["issues"].as_array().unwrap().len(), 2);
        let team_issue = "/v1/projects/other/issues/team";
        let team_assignment = format!("{team_issue}/assignee");
        request(
            "PUT",
            team_issue,
            &alice,
            json!({"title":"Team issue","description":"Assigned to a teammate","criteria":""}),
        )
        .await;
        let assign_bob = json!({"version":0,"memberId":bob_id});
        let token_assign = Request::patch(&team_assignment)
            .header(header::AUTHORIZATION, format!("Bearer {admin}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(assign_bob.to_string()))
            .unwrap();
        assert_eq!(app.clone().oneshot(token_assign).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        let (_, delegated) = request("PATCH", &team_assignment, &alice, assign_bob.clone()).await;
        assert_eq!(delegated, json!({"assigneeId":bob_id,"assigneeName":"Bob Example","assignedToMe":false,"canAssign":true,"version":1}));
        assert_eq!(request("PATCH", &team_assignment, &alice, assign_bob.clone()).await.1, delegated);
        let (_, assigned_to_bob) = request("GET", my_issues, &bob, json!(null)).await;
        assert_eq!(assigned_to_bob["issues"][0]["id"], "team");
        let (_, legacy_inbox) = request("GET", "/v1/workspace/notifications?unread=true", &bob, json!(null)).await;
        assert!(legacy_inbox["notifications"].as_array().unwrap().iter()
            .all(|notice| notice["kind"] != "assignment"));
        let (_, legacy_count) = request("GET", "/v1/workspace/notifications/unread-count", &bob, json!(null)).await;
        let (_, new_count) = request("GET", "/v1/workspace/notifications/unread-count?include_assignment=true", &bob, json!(null)).await;
        assert_eq!(new_count["unread"].as_i64().unwrap(), legacy_count["unread"].as_i64().unwrap()+1);
        let (_, inbox) = request("GET", "/v1/workspace/notifications?unread=true&include_assignment=true", &bob, json!(null)).await;
        let notices: Vec<_> = inbox["notifications"].as_array().unwrap().iter()
            .filter(|notice| notice["issueId"] == "team").collect();
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0]["kind"], "assignment");
        assert_eq!(notices[0]["actorName"], "Alice Example");
        assert!(notices[0]["taskId"].is_null());
        assert!(notices[0]["state"].is_null());
        assert!(!inbox.to_string().contains("accountKey"));
        let (_, cleared) = request("PATCH", &team_assignment, &alice, json!({"version":1,"memberId":null})).await;
        assert_eq!(cleared["version"], 2);
        assert!(cleared["assigneeId"].is_null());
        assert_eq!(request("PATCH", &team_assignment, &alice, assign_bob).await.0, StatusCode::CONFLICT);
        let (_, team_activity) = request("GET", &format!("{team_issue}/activity"), &bob, json!(null)).await;
        let events = team_activity["events"].as_array().unwrap();
        assert_eq!(events.len(), 3);
        for (event, assigned) in events.iter().zip([false, true]) {
            assert_eq!(event["kind"], "assignment");
            assert_eq!(event["assigned"], assigned);
            assert_eq!(event["assigneeName"], "Bob Example");
            assert_eq!(event["author"], json!({"kind":"account","name":"Alice Example"}));
        }
        assert!(!team_activity.to_string().contains("accountKey"));
        for (member_id, expected) in [
            ("------------------------------------", StatusCode::BAD_REQUEST),
            ("00000000-0000-0000-0000-000000000000", StatusCode::NOT_FOUND),
        ] {
            let invalid = Request::patch(&team_assignment)
                .header(header::COOKIE, cookie_value(&alice))
                .header(header::ORIGIN, ORIGIN)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({"version":2,"memberId":member_id}).to_string()))
                .unwrap();
            assert_eq!(app.clone().oneshot(invalid).await.unwrap().status(), expected);
        }
        let (first, second) = tokio::join!(
            request("PATCH", &team_assignment, &alice, json!({"version":2,"memberId":bob_id})),
            request("PATCH", &team_assignment, &bob, json!({"version":2,"memberId":alice_id})),
        );
        let statuses = [first.0, second.0];
        assert!(statuses.contains(&StatusCode::OK) && statuses.contains(&StatusCode::CONFLICT));
        let (_, detail) = request("GET", team_issue, &alice, json!(null)).await;
        assert_eq!(detail["assignment"]["version"], 3);
        let identity = OperatorIdentity {
            name: "Robert Example".into(),
            key: "bob-key".into(),
            handle: Some("bclark".into()),
            can_manage_device_grants: false,
            can_manage_model_settings: false,
        };
        let reconnected = sqlx::PgPool::connect(&url).await.unwrap();
        crate::workspace::members::register(&reconnected, &identity).await.unwrap();
        let (_, renamed) = request("GET", &format!("{members}?q=bclark"), &alice, json!(null)).await;
        assert_eq!(renamed, json!({"members":[{"id":bob_id,"name":"Robert Example","handle":"bclark","isMe":false}]}));

        let team_comments = format!("{team_issue}/comments");
        let mention = json!({"id":"direct-mention","body":"Could you check this?","mentionedMemberIds":[bob_id]});
        let (status, posted) = request("POST", &team_comments, &alice, mention.clone()).await;
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(request("POST", &team_comments, &alice, mention).await.0, StatusCode::OK);
        assert_eq!(
            request("POST", &team_comments, &alice, json!({"id":"direct-mention","body":"Could you check this?"})).await.0,
            StatusCode::CONFLICT
        );
        for invalid_member in [alice_id, "00000000-0000-0000-0000-000000000000"] {
            let invalid = Request::post(&team_comments)
                .header(header::COOKIE, cookie_value(&alice))
                .header(header::ORIGIN, ORIGIN)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({
                    "id":"bad-mention","body":"Invalid target","mentionedMemberIds":[invalid_member]
                }).to_string()))
                .unwrap();
            assert_eq!(app.clone().oneshot(invalid).await.unwrap().status(), StatusCode::BAD_REQUEST);
        }
        let token_mention = Request::post(&team_comments)
            .header(header::AUTHORIZATION, format!("Bearer {admin}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({
                "id":"token-mention","body":"From a token","mentionedMemberIds":[bob_id]
            }).to_string()))
            .unwrap();
        assert_eq!(app.clone().oneshot(token_mention).await.unwrap().status(), StatusCode::UNAUTHORIZED);

        let inbox = "/v1/workspace/notifications?unread=true";
        let (_, unfollowed) = request("GET", team_issue, &bob, json!(null)).await;
        assert_eq!(unfollowed["following"], false);
        let (_, mentioned) = request("GET", inbox, &bob, json!(null)).await;
        let notices = mentioned["notifications"].as_array().unwrap();
        assert_eq!(notices.iter().filter(|notice| notice["issueId"] == "team").count(), 1);
        let notice = &notices[0];
        assert_eq!(notice["kind"], "comment");
        assert_eq!(notice["mentioned"], true);
        assert_eq!(notice["actorName"], "Alice Example");
        let anchor = format!("comment:{}", posted["cursor"]);
        assert_eq!(notice["activityId"], anchor);
        let (_, targeted) = request("GET", &format!("{team_issue}/activity?at={anchor}"), &bob, json!(null)).await;
        assert_eq!(targeted["events"][0]["commentId"], "direct-mention");
        assert_eq!(targeted["events"][0]["mentions"], json!(["Robert Example"]));
        assert!(!targeted.to_string().contains("accountKey"));

        assert_eq!(request("PUT", &format!("{team_issue}/follow"), &bob, json!(null)).await.0, StatusCode::OK);
        let followed = json!({"id":"followed-mention","body":"One more thing","mentionedMemberIds":[bob_id,bob_id]});
        assert_eq!(request("POST", &team_comments, &alice, followed).await.0, StatusCode::CREATED);
        let (_, mentioned_twice) = request("GET", inbox, &bob, json!(null)).await;
        let team_notices: Vec<_> = mentioned_twice["notifications"].as_array().unwrap()
            .iter().filter(|notice| notice["issueId"] == "team").collect();
        assert_eq!(team_notices.len(), 2);
        assert!(team_notices.iter().all(|notice| notice["mentioned"] == true));
        let (_, plain) = request("POST", &team_comments, &alice, json!({
            "id":"plain-comment","body":"Another update"
        })).await;
        let (_, notifications) = request("GET", inbox, &bob, json!(null)).await;
        let newest = &notifications["notifications"][0];
        assert_eq!(newest["mentioned"], false);
        assert_eq!(newest["activityId"], format!("comment:{}", plain["cursor"]));

        let mut pending = pool.begin().await.unwrap();
        let invisible: i64 = sqlx::query_scalar(
            "INSERT INTO pika_workspace_notifications (account_key,project_id,issue_id,kind,created_at)
             VALUES ('bob-key','identity','shared','edited',statement_timestamp()) RETURNING id",
        ).fetch_one(&mut *pending).await.unwrap();
        request("POST", &team_comments, &alice, json!({"id":"before-clearing","body":"Read now"})).await;
        let full_inbox = format!("{inbox}&include_unblocked=true&include_assignment=true");
        let (_, visible) = request("GET", &full_inbox, &bob, json!(null)).await;
        let cursor = visible["notifications"][0]["id"].as_str().unwrap();
        assert!(invisible < cursor.parse::<i64>().unwrap());
        let read_through = format!("/v1/workspace/notifications/read-through/{cursor}");
        assert_eq!(request("PUT", &read_through, &alice, json!(null)).await.1, json!({"updated":0}));
        request("POST", &team_comments, &alice, json!({"id":"after-clearing-cursor","body":"Read later"})).await;
        let (_, updated) = request("PUT", &read_through, &bob, json!(null)).await;
        assert_eq!(updated["updated"], visible["notifications"].as_array().unwrap().len());
        assert_eq!(request("PUT", &read_through, &bob, json!(null)).await.1, json!({"updated":0}));
        pending.commit().await.unwrap();
        let (_, remaining) = request("GET", &full_inbox, &bob, json!(null)).await;
        let remaining = remaining["notifications"].as_array().unwrap();
        assert_eq!(remaining.len(), 2);
        assert_eq!(remaining[1]["id"], invisible.to_string());
        assert!(remaining[0]["id"].as_str().unwrap().parse::<i64>().unwrap() > cursor.parse::<i64>().unwrap());

        let read = format!("/v1/workspace/notifications/{cursor}/read");
        let denied = Request::delete(&read)
            .header(header::COOKIE, cookie_value(&alice))
            .header(header::ORIGIN, ORIGIN)
            .body(Body::empty())
            .unwrap();
        assert_eq!(app.clone().oneshot(denied).await.unwrap().status(), StatusCode::NOT_FOUND);
        for _ in 0..2 {
            assert_eq!(request("DELETE", &read, &bob, json!(null)).await.0, StatusCode::NO_CONTENT);
        }
        let (_, restored) = request("GET", &full_inbox, &bob, json!(null)).await;
        assert_eq!(restored["notifications"][1]["id"], cursor);

        let (_, searchable) = request("POST", &team_comments, &alice, json!({
            "id":"searchable","body":format!("{} durable handoff signal near the end.", "Earlier context. ".repeat(120))
        })).await;
        let search = "/v1/workspace/search?q=%22durable+handoff%22";
        let (_, legacy_search) = request("GET", search, &bob, json!(null)).await;
        assert_eq!(legacy_search["results"], json!([]));
        let (_, mixed_search) = request("GET", &format!("{search}&include_comments=true"), &bob, json!(null)).await;
        let (_, comment_search) = request("GET", &format!("{search}&kind=comment"), &bob, json!(null)).await;
        assert_eq!(mixed_search, comment_search);
        let hit = &comment_search["results"][0];
        let anchor = format!("comment:{}", searchable["cursor"]);
        assert_eq!(hit["kind"], "comment");
        assert_eq!(hit["id"], anchor);
        assert_eq!(hit["issueId"], "team");
        assert_eq!(hit["title"], "Team issue");
        let excerpt = hit["excerpt"].as_str().unwrap();
        assert!(excerpt.contains("durable handoff") && excerpt.chars().count() <= 280);
        let (_, page) = request("GET", &format!("{team_issue}/activity?at={anchor}"), &bob, json!(null)).await;
        assert_eq!(page["events"][0]["commentId"], "searchable");
        request("PATCH", &format!("{team_comments}/searchable"), &alice, json!({
            "body":"The revised chronology goes here.","revision":1
        })).await;
        let (_, old_text) = request("GET", &format!("{search}&kind=comment"), &bob, json!(null)).await;
        assert_eq!(old_text["results"], json!([]));
        let revised_query = "/v1/workspace/search?kind=comment&q=revised+chronology";
        let (_, revised) = request("GET", revised_query, &bob, json!(null)).await;
        assert_eq!(revised["results"][0]["id"], anchor);
        let denied_search = Request::get(revised_query).body(Body::empty()).unwrap();
        assert_eq!(app.clone().oneshot(denied_search).await.unwrap().status(), StatusCode::UNAUTHORIZED);

        let (_, current) = request("GET", team_issue, &alice, json!(null)).await;
        request("PUT", &format!("{team_issue}/archive"), &alice, json!({
            "version":current["version"],"archived":true
        })).await;
        let (_, archived_comments) = request("GET", revised_query, &bob, json!(null)).await;
        assert_eq!(archived_comments["results"], json!([]));

        let decision_issue = "/v1/projects/other/issues/decision";
        request("PUT", decision_issue, &alice, json!({
            "title":"Confirm the rollout window","description":"Record the decision","criteria":""
        })).await;
        request("PATCH", &format!("{decision_issue}/assignee"), &alice, json!({
            "version":0,"memberId":bob_id
        })).await;
        request("PUT", &format!("{decision_issue}/follow"), &alice, json!(null)).await;
        assert_eq!(request("GET", decision_issue, &bob, json!(null)).await.1["following"], false);
        request("POST", "/v1/tasks", &alice, json!({
            "requestId":"decision-review","project":"other","issueId":"decision","outcome":"Review rollout",
            "review":{"revision":"a".repeat(40),"patch":"diff --git a/a b/a\nnew file mode 100644\nindex 0000000..e69de29\n"}
        })).await;
        sqlx::raw_sql(
            "INSERT INTO pika_review_questions(workflow_id,round,question,reason)
             VALUES ('task-decision-review',1,'When should the rollout start?','A time is required');
             UPDATE pika_review_workflows SET phase='waiting' WHERE id='task-decision-review';
             INSERT INTO pika_implementation_tasks(id,project,issue_id,executor_id,request,local_request,trace_id)
             VALUES ('implementation-decision','other','decision','fixture','{\"outcome\":\"Apply rollout\"}','{}',repeat('a',32)),
                    ('implementation-budget','other','decision','fixture','{\"outcome\":\"Budget wait\"}','{}',repeat('b',32));
             INSERT INTO pika_implementation_task_questions(task_id,question_id,question,reason)
             VALUES ('implementation-decision','question-1','What window should be used?','A time is required');
             INSERT INTO pika_implementation_task_events(task_id,event)
             VALUES ('implementation-decision','{\"phase\":\"waiting\",\"state\":\"waiting\"}'),
                    ('implementation-budget','{\"phase\":\"waiting\",\"state\":\"waiting\"}');",
        ).execute(&pool).await.unwrap();
        let (_, responsible_inbox) = request("GET", &full_inbox, &bob, json!(null)).await;
        let questions: Vec<_> = responsible_inbox["notifications"].as_array().unwrap().iter()
            .filter(|notice| notice["issueId"] == "decision" && notice["kind"] != "assignment")
            .map(|notice| (&notice["taskId"], &notice["state"])).collect();
        assert_eq!(questions, vec![
            (&json!("implementation-decision"), &json!("needs_answer")),
            (&json!("task-decision-review"), &json!("needs_answer")),
        ]);
        assert!(!responsible_inbox.to_string().contains("What window"));
        let (_, follower_inbox) = request("GET", &full_inbox, &alice, json!(null)).await;
        let task_states: Vec<_> = follower_inbox["notifications"].as_array().unwrap().iter()
            .filter(|notice| notice["issueId"] == "decision").map(|notice| &notice["state"]).collect();
        assert_eq!(task_states, vec![&json!("waiting"), &json!("needs_answer"), &json!("needs_answer")]);

        request("PUT", &format!("{decision_issue}/follow"), &bob, json!(null)).await;
        sqlx::raw_sql(
            "INSERT INTO pika_implementation_task_answers(task_id,question_id,answer)
             VALUES ('implementation-decision','question-1','Use the next slot');
             INSERT INTO pika_implementation_task_questions(task_id,question_id,question,reason)
             VALUES ('implementation-decision','question-2','Which timezone?','A timezone is required'),
                    ('implementation-decision','question-2','Which timezone?','A timezone is required')
             ON CONFLICT DO NOTHING;",
        ).execute(&pool).await.unwrap();
        let (_, after_retry) = request("GET", &full_inbox, &bob, json!(null)).await;
        assert_eq!(after_retry["notifications"].as_array().unwrap().iter().filter(|notice|
            notice["taskId"] == "implementation-decision" && notice["state"] == "needs_answer"
        ).count(), 2);

        let batch_path = "/v1/projects/other/issue-assignments";
        let batch_issues = "/v1/projects/other/issues";
        for id in ["batch-a", "batch-b", "batch-c"] {
            request("PUT", &format!("{batch_issues}/{id}"), &alice, json!({
                "title":id,"description":"Bulk assignment fixture","criteria":""
            })).await;
        }
        let batch = |a, b, member: Option<&str>| json!({
            "issues":[{"id":"batch-b","assignmentVersion":b},{"id":"batch-a","assignmentVersion":a}],
            "memberId":member
        });
        let command = batch(0, 0, Some(bob_id));
        assert_denied("PATCH", batch_path, &alice, "https://another.example", &command).await;
        let shared_token = Request::patch(batch_path)
            .header(header::AUTHORIZATION, format!("Bearer {admin}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(command.to_string()))
            .unwrap();
        assert_eq!(app.clone().oneshot(shared_token).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        assert_eq!(request("PATCH", batch_path, &alice, command.clone()).await.1, json!({"updated":2}));
        assert_eq!(request("PATCH", batch_path, &alice, command).await.1, json!({"updated":0}));
        let (_, list) = request("GET", &format!("{batch_issues}?q=batch-"), &alice, json!(null)).await;
        let list = list.as_array().unwrap();
        assert_eq!(list.len(), 3);
        for issue in &list[..2] {
            assert_eq!(issue["assigneeName"], "Robert Example");
            assert_eq!(issue["assignmentVersion"], 1);
        }
        assert!(list[2]["assigneeName"].is_null());
        let (_, inbox) = request("GET", &full_inbox, &bob, json!(null)).await;
        assert_eq!(inbox["notifications"].as_array().unwrap().iter().filter(|notice|
            matches!(notice["issueId"].as_str(), Some("batch-a" | "batch-b")) && notice["kind"] == "assignment"
                && notice["actorName"] == "Alice Example"
        ).count(), 2);

        request("PATCH", &format!("{batch_issues}/batch-b/assignee"), &alice, json!({
            "version":1,"memberId":alice_id
        })).await;
        assert_eq!(request("PATCH", batch_path, &alice, batch(1, 1, None)).await.0, StatusCode::CONFLICT);
        let (_, untouched) = request("GET", &format!("{batch_issues}/batch-a"), &alice, json!(null)).await;
        assert_eq!(untouched["assignment"]["assigneeId"], bob_id);
        assert_eq!(request("PATCH", batch_path, &alice, batch(1, 2, None)).await.1, json!({"updated":2}));
        let (_, activity) = request("GET", &format!("{batch_issues}/batch-a/activity"), &alice, json!(null)).await;
        assert_eq!(activity["events"][0]["kind"], "assignment");
        assert_eq!(activity["events"][0]["assigned"], false);
        assert_eq!(activity["events"][1]["assigned"], true);
        assert_eq!(activity["events"][1]["author"], json!({"kind":"account","name":"Alice Example"}));
        let token_claim = axum::http::Request::put(assignee.as_str())
            .header(header::AUTHORIZATION, format!("Bearer {admin}"))
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            app.oneshot(token_claim).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        std::fs::remove_dir_all(&assets).unwrap();
    }

    async fn exercise_notifications(
        app: &Router,
        pool: &sqlx::PgPool,
        alice: &HeaderValue,
        bob: &HeaderValue,
    ) {
        use axum::{
            body::Body,
            http::{Request, StatusCode},
        };
        use http_body_util::BodyExt;
        use tower::ServiceExt;

        let call =
            |method: &str, path: &str, cookie: &HeaderValue, body: serde_json::Value, expected| {
                let app = app.clone();
                let request = Request::builder()
                    .method(method)
                    .uri(path)
                    .header(
                        header::COOKIE,
                        cookie.to_str().unwrap().split(';').next().unwrap(),
                    )
                    .header(header::CONTENT_TYPE, "application/json")
                    .header(header::ORIGIN, ORIGIN)
                    .body(Body::from(body.to_string()))
                    .unwrap();
                async move {
                    let response = app.oneshot(request).await.unwrap();
                    let status = response.status();
                    let bytes = response.into_body().collect().await.unwrap().to_bytes();
                    assert_eq!(status, expected, "{}", String::from_utf8_lossy(&bytes));
                    if bytes.is_empty() {
                        json!(null)
                    } else {
                        serde_json::from_slice(&bytes).unwrap()
                    }
                }
            };
        let following = "/v1/projects/identity/issues/shared/follow";
        let issue = "/v1/projects/identity/issues/shared";
        let comments = "/v1/projects/identity/issues/shared/comments";
        let inbox = "/v1/workspace/notifications";
        let unread_count = format!("{inbox}/unread-count");
        async fn read_signal(body: &mut Body) -> axum::body::Bytes {
            tokio::time::timeout(Duration::from_secs(1), body.frame())
                .await.unwrap().unwrap().unwrap().into_data().unwrap()
        }
        let subscribe = async |cookie: &HeaderValue| {
            let response = app.clone().oneshot(
                Request::get("/v1/workspace/task-updates")
                    .header(header::COOKIE, cookie.to_str().unwrap().split(';').next().unwrap())
                    .body(Body::empty()).unwrap(),
            ).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let mut body = response.into_body();
            assert_eq!(read_signal(&mut body).await.as_ref(), b"data: refresh-all\n\n");
            body
        };
        for _ in 0..2 {
            assert_eq!(
                call("PUT", following, alice, json!(null), StatusCode::OK).await,
                json!({"following":true})
            );
        }
        assert_eq!(
            call("GET", issue, alice, json!(null), StatusCode::OK).await["following"],
            true
        );
        assert_eq!(
            call("GET", &unread_count, alice, json!(null), StatusCode::OK).await,
            json!({"unread":0})
        );
        let mut alice_stream = subscribe(alice).await;
        let mut bob_stream = subscribe(bob).await;
        let other_comment = json!({"id":"comment-from-bob","body":"New update."});
        call(
            "POST",
            comments,
            bob,
            other_comment.clone(),
            StatusCode::CREATED,
        )
        .await;
        assert_eq!(read_signal(&mut alice_stream).await.as_ref(), b"data: notifications\n\n");
        assert!(tokio::time::timeout(Duration::from_millis(100), bob_stream.frame()).await.is_err());
        drop((alice_stream, bob_stream));
        call("POST", comments, bob, other_comment, StatusCode::OK).await;
        call(
            "POST",
            comments,
            alice,
            json!({"id":"own-comment","body":"My own update."}),
            StatusCode::CREATED,
        )
        .await;
        call(
            "POST",
            "/v1/projects/other/issues/shared/comments",
            bob,
            json!({"id":"other","body":"Unfollowed issue."}),
            StatusCode::CREATED,
        )
        .await;
        call("PATCH", issue, bob, json!({"version":3,"title":"Edited by Bob","description":"Imported context","criteria":""}), StatusCode::OK).await;
        call("POST", "/v1/tasks", bob, json!({
            "requestId":"notify-review","project":"identity","issueId":"shared","outcome":"Check the notification flow",
            "review":{"revision":"a".repeat(40),"patch":"diff --git a/a b/a\nnew file mode 100644\nindex 0000000..e69de29\n"}
        }), StatusCode::ACCEPTED).await;
        sqlx::query(
            "UPDATE pika_review_workflows SET phase='waiting' WHERE id='task-notify-review'",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO pika_implementation_tasks(id, project, issue_id, executor_id, request, local_request, trace_id)
             VALUES ('impl-notify','identity','shared','fixture','{\"outcome\":\"Build notifications\"}','{}',repeat('a',32))",
        ).execute(pool).await.unwrap();
        sqlx::query(
            "INSERT INTO pika_implementation_task_events(task_id,event)
             VALUES ('impl-notify','{\"phase\":\"waiting\",\"state\":\"waiting\"}'),
                    ('impl-notify','{\"phase\":\"waiting\",\"state\":\"waiting\",\"kind\":\"answer_accepted\"}'),
                    ('impl-notify','{\"phase\":\"failed\",\"state\":\"failed\"}')",
        ).execute(pool).await.unwrap();

        let page = call("GET", inbox, alice, json!(null), StatusCode::OK).await;
        let events = page["notifications"].as_array().unwrap();
        assert_eq!(
            events
                .iter()
                .map(|event| event["kind"].as_str().unwrap())
                .collect::<Vec<_>>(),
            [
                "implementation",
                "implementation",
                "review",
                "edited",
                "comment"
            ]
        );
        assert_eq!(events[4]["actorName"], "Bob Example");
        assert_eq!(events[2]["state"], "waiting");
        assert_eq!(events[2]["taskId"], "task-notify-review");
        assert!(!page.to_string().contains("alice-key"));
        let read = format!("{inbox}/{}/read", events[4]["id"].as_str().unwrap());
        call("PUT", &read, bob, json!(null), StatusCode::NOT_FOUND).await;
        let mut alice_stream = subscribe(alice).await;
        call("PUT", &read, alice, json!(null), StatusCode::NO_CONTENT).await;
        assert_eq!(read_signal(&mut alice_stream).await.as_ref(), b"data: notifications\n\n");
        call("PUT", &read, alice, json!(null), StatusCode::NO_CONTENT).await;
        assert!(tokio::time::timeout(Duration::from_millis(100), alice_stream.frame()).await.is_err());
        drop(alice_stream);
        let unread = call(
            "GET",
            &format!("{inbox}?unread=true"),
            alice,
            json!(null),
            StatusCode::OK,
        )
        .await;
        assert_eq!(unread["notifications"].as_array().unwrap().len(), 4);
        let all = call("GET", inbox, alice, json!(null), StatusCode::OK).await;
        assert_eq!(all["notifications"][4]["read"], true);
        call("DELETE", following, alice, json!(null), StatusCode::OK).await;
        call(
            "POST",
            comments,
            bob,
            json!({"id":"after-unfollow","body":"No new notification."}),
            StatusCode::CREATED,
        )
        .await;
        assert_eq!(
            call("GET", &unread_count, alice, json!(null), StatusCode::OK).await,
            json!({"unread":4})
        );
        assert_eq!(
            call("GET", &unread_count, bob, json!(null), StatusCode::OK).await,
            json!({"unread":0})
        );
        let full_inbox = format!("{inbox}?include_unblocked=true");
        let full_count = format!("{unread_count}?include_unblocked=true");
        let dependent = "/v1/projects/other/issues/shared";
        let follow_dependent = format!("{dependent}/follow");
        for account in [alice, bob] {
            call(
                "PUT",
                &follow_dependent,
                account,
                json!(null),
                StatusCode::OK,
            )
            .await;
        }
        let first = "/v1/projects/identity/issues/predecessor-a";
        let second = "/v1/projects/identity/issues/predecessor-b";
        let draft = || json!({"title":"Predecessor","description":"Prepare dependent work","criteria":"","status":"todo"});
        for path in [first, second] {
            call("PUT", path, bob, draft(), StatusCode::CREATED).await;
            call(
                "PUT",
                &format!("{path}/relations/blocks/other/shared"),
                bob,
                json!(null),
                StatusCode::NO_CONTENT,
            )
            .await;
        }
        let edit = |version, status| {
            let mut body = draft();
            body["version"] = json!(version);
            body["status"] = json!(status);
            body
        };
        call("PATCH", first, bob, edit(1, "done"), StatusCode::OK).await;
        assert_eq!(
            call("GET", &full_count, alice, json!(null), StatusCode::OK).await,
            json!({"unread":4})
        );
        call("PATCH", first, bob, edit(2, "todo"), StatusCode::OK).await;
        tokio::join!(
            call("PATCH", first, bob, edit(3, "done"), StatusCode::OK),
            call("PATCH", second, bob, edit(1, "canceled"), StatusCode::OK),
        );
        let page = call("GET", &full_inbox, alice, json!(null), StatusCode::OK).await;
        let updates = page["notifications"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|event| event["kind"] == "unblocked")
            .collect::<Vec<_>>();
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0]["projectId"], "other");
        assert_eq!(updates[0]["issueId"], "shared");
        assert_eq!(updates[0]["actorName"], "Bob Example");
        assert!(updates[0]["taskId"].is_null());
        assert_eq!(
            call("GET", &full_count, bob, json!(null), StatusCode::OK).await,
            json!({"unread":0})
        );
        call(
            "DELETE",
            &follow_dependent,
            alice,
            json!(null),
            StatusCode::OK,
        )
        .await;
        call(
            "DELETE",
            &format!("{first}/relations/blocks/other/shared"),
            bob,
            json!(null),
            StatusCode::NO_CONTENT,
        )
        .await;
        assert_eq!(
            call("GET", &full_count, alice, json!(null), StatusCode::OK).await,
            json!({"unread":5})
        );
        call("PATCH", second, bob, edit(2, "todo"), StatusCode::OK).await;
        let link = format!("{second}/relations/blocks/other/shared");
        for _ in 0..2 {
            call("DELETE", &link, bob, json!(null), StatusCode::NO_CONTENT).await;
        }
        assert_eq!(
            call("GET", &full_count, alice, json!(null), StatusCode::OK).await,
            json!({"unread":6})
        );
        assert_eq!(
            call("GET", &unread_count, alice, json!(null), StatusCode::OK).await,
            json!({"unread":4})
        );
        let legacy = call("GET", inbox, alice, json!(null), StatusCode::OK).await;
        assert!(
            legacy["notifications"]
                .as_array()
                .unwrap()
                .iter()
                .all(|event| event["kind"] != "unblocked")
        );
    }

    #[test]
    fn login_destinations_never_leave_the_workspace() {
        for path in [
            "//example.com",
            "https://example.com",
            "/workspace/\\example.com",
            "/v1/jobs",
        ] {
            assert_eq!(workspace_path(Some(path)), "/workspace");
        }
        assert_eq!(
            workspace_path(Some("/workspace/project/issue")),
            "/workspace/project/issue"
        );
    }
}
