use super::Outcome;
use axum::{
    Json, Router,
    body::{Body, Bytes, to_bytes},
    extract::{Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use futures_util::{StreamExt, stream};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    env,
    fs::File,
    io::{Read, Write},
    net::{Ipv4Addr, TcpListener},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio::io::AsyncReadExt;
use tokio::sync::{Semaphore, mpsc, oneshot, watch};

use super::model_settlements::SettlementJournal;

mod request_policy;

const SETTINGS: &str = "PIKA_IMPLEMENTATION_MODEL_GATEWAY_CONFIG_FILE";
const EXECUTOR_TOKEN: &str = "PIKA_IMPLEMENTATION_MODEL_GATEWAY_EXECUTOR_TOKEN_FILE";
const UPSTREAM_TOKEN: &str = "PIKA_IMPLEMENTATION_MODEL_GATEWAY_UPSTREAM_TOKEN_FILE";
const SUBSCRIPTION_DIRECTORY: &str = "PIKA_IMPLEMENTATION_MODEL_GATEWAY_SUBSCRIPTION_DIRECTORY";
const SUBSCRIPTION_HELPER: &str = "PIKA_IMPLEMENTATION_MODEL_GATEWAY_SUBSCRIPTION_HELPER";
const CODEX_URL: &str = "https://chatgpt.com/backend-api/codex/responses";
const ALLOW_LOCAL: &str = "PIKA_IMPLEMENTATION_MODEL_GATEWAY_ALLOW_LOOPBACK_HTTP";
const CHILD_TOKEN: &str = "PIKA_IMPLEMENTATION_MODEL_GATEWAY_BEARER";
const MAX_REQUEST: usize = 8 * 1024 * 1024;
const MAX_EVENT: usize = 1024 * 1024;
const MAX_STREAM: usize = 32 * 1024 * 1024;
const MAX_UNITS: u64 = 1_000_000_000;
const CENTRAL_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Settings {
    central_url: String,
    executor_id: String,
    upstream_url: String,
    provider: String,
    model: String,
    version: String,
    context_window: u64,
    max_output_tokens: u64,
    #[serde(default)]
    authentication: Authentication,
}

#[derive(Default, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
enum Authentication {
    #[default]
    ApiKey,
    PiCodex {
        project: String,
    },
}

#[derive(Clone)]
enum UpstreamAuth {
    ApiKey(String),
    PiCodex {
        directory: PathBuf,
        helper: PathBuf,
        project: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CodexCredential {
    token: String,
    account: String,
}

impl UpstreamAuth {
    async fn authenticate(
        &self,
        request: reqwest::RequestBuilder,
    ) -> std::io::Result<reqwest::RequestBuilder> {
        let (directory, helper) = match self {
            Self::ApiKey(token) => return Ok(request.bearer_auth(token)),
            Self::PiCodex {
                directory, helper, ..
            } => (directory, helper),
        };
        let error = || std::io::Error::other("Invalid implementation subscription credential");
        let mut child = tokio::process::Command::new(helper)
            .arg(directory)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let credential = tokio::time::timeout(Duration::from_secs(18), async {
            let stdout = child.stdout.take().ok_or_else(error)?;
            let mut bytes = Vec::new();
            stdout.take(65_537).read_to_end(&mut bytes).await?;
            if bytes.len() > 65_536 || !child.wait().await?.success() {
                return Err(error());
            }
            serde_json::from_slice::<CodexCredential>(&bytes).map_err(|_| error())
        })
        .await
        .map_err(|_| error())??;
        if credential.token.is_empty()
            || credential.token.len() > 32_768
            || !credential.token.bytes().all(|byte| byte.is_ascii_graphic())
            || !central_id(&credential.account)
        {
            return Err(error());
        }
        Ok(request
            .bearer_auth(credential.token)
            .header("chatgpt-account-id", credential.account)
            .header("originator", "pi")
            .header("openai-beta", "responses=experimental"))
    }
}

#[derive(Clone)]
pub(super) struct GatewayConfig {
    central: Url,
    upstream: Url,
    executor_id: String,
    executor_token: String,
    upstream_auth: UpstreamAuth,
    provider: String,
    model: String,
    version: String,
    context_window: u64,
    max_output_tokens: u64,
}

#[derive(Debug)]
struct ProbeFailure {
    reason: &'static str,
    detail: &'static str,
}

impl ProbeFailure {
    const CONFIGURATION: Self = Self {
        reason: "configuration",
        detail: "Implementation model gateway configuration is invalid or missing",
    };
    const CREDENTIALS: Self = Self {
        reason: "credentials",
        detail: "Implementation model authorization could not be loaded",
    };
    const ACCESS_DENIED: Self = Self {
        reason: "access_denied",
        detail: "Implementation model provider rejected authentication or access",
    };
    const RATE_LIMITED: Self = Self {
        reason: "rate_limited",
        detail: "Implementation model provider limited the request",
    };
    const UNAVAILABLE: Self = Self {
        reason: "unavailable",
        detail: "Implementation model provider could not be reached",
    };
    const INVALID_RESPONSE: Self = Self {
        reason: "invalid_response",
        detail: "Implementation model check did not complete with output usage",
    };
}

impl GatewayConfig {
    pub(super) fn model(&self) -> &str {
        &self.model
    }

    async fn probe(&self, client: &Client, project: &str) -> Result<(), ProbeFailure> {
        if let UpstreamAuth::PiCodex { project: owner, .. } = &self.upstream_auth
            && owner != project
        {
            return Err(ProbeFailure::CONFIGURATION);
        }
        let request = self
            .provider_request(
                client,
                json!({
                    "model": self.model, "stream": true, "store": false,
                    "max_output_tokens": self.max_output_tokens.min(64),
                    "instructions": "Reply with OK.", "input": "Verify model access."
                }),
            )
            .await
            .map_err(|_| ProbeFailure::CREDENTIALS)?;
        let mut response = request
            .send()
            .await
            .map_err(|_| ProbeFailure::UNAVAILABLE)?;
        if !is_provider_stream(&response) {
            return Err(match response.status() {
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => ProbeFailure::ACCESS_DENIED,
                StatusCode::TOO_MANY_REQUESTS => ProbeFailure::RATE_LIMITED,
                status if status.is_server_error() => ProbeFailure::UNAVAILABLE,
                _ => ProbeFailure::INVALID_RESPONSE,
            });
        }
        let mut events = Events {
            normalized: matches!(self.upstream_auth, UpstreamAuth::PiCodex { .. }).then(Vec::new),
            ..Events::default()
        };
        let mut received = 0usize;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| ProbeFailure::INVALID_RESPONSE)?
        {
            received += chunk.len();
            if received > 512 * 1024 || events.push(&chunk, Instant::now()).is_err() {
                return Err(ProbeFailure::INVALID_RESPONSE);
            }
            if let Some(terminal) = events.terminal {
                if matches!(terminal.outcome, ModelOutcome::Succeeded)
                    && terminal.usage.is_some_and(|usage| usage.output > 0)
                {
                    return Ok(());
                }
                break;
            }
        }
        Err(ProbeFailure::INVALID_RESPONSE)
    }

    async fn provider_request(
        &self,
        client: &Client,
        mut payload: Value,
    ) -> std::io::Result<reqwest::RequestBuilder> {
        if matches!(self.upstream_auth, UpstreamAuth::PiCodex { .. }) {
            prepare_codex_request(&mut payload);
        }
        self.upstream_auth
            .authenticate(
                client
                    .post(self.upstream.clone())
                    .header(header::ACCEPT, "text/event-stream")
                    .json(&payload),
            )
            .await
    }

    pub(super) fn from_env() -> Outcome<Option<Self>> {
        let (settings, executor, upstream, subscription) =
            match (
                env::var_os(SETTINGS),
                env::var_os(EXECUTOR_TOKEN),
                env::var_os(UPSTREAM_TOKEN),
                env::var_os(SUBSCRIPTION_DIRECTORY),
            ) {
                (None, None, None, None) => return Ok(None),
                (Some(settings), Some(executor), upstream, subscription) => {
                    (settings, executor, upstream, subscription)
                }
                _ => return Err(
                    "Implementation model gateway configuration and executor token are required"
                        .into(),
                ),
            };
        let local = env::var(ALLOW_LOCAL).as_deref() == Ok("1");
        let settings: Settings = serde_json::from_slice(&read_file(Path::new(&settings), 16_384)?)
            .map_err(|_| "Invalid implementation model gateway configuration")?;
        let upstream_auth = match (&settings.authentication, upstream, subscription) {
            (Authentication::ApiKey, Some(token), None) => {
                UpstreamAuth::ApiKey(read_token(Path::new(&token))?)
            }
            (Authentication::PiCodex { project }, None, Some(directory)) => {
                let helper = env::var_os(SUBSCRIPTION_HELPER)
                    .ok_or("Implementation subscription credential helper is required")?;
                let directory = PathBuf::from(directory);
                if !directory.is_absolute() {
                    return Err("Implementation subscription directory must be absolute".into());
                }
                let canonical_directory = directory.canonicalize()?;
                if let Some(checkout) = env::var_os("PIKA_PROJECT_ROOT") {
                    let checkout = PathBuf::from(checkout).canonicalize()?;
                    if canonical_directory.starts_with(&checkout)
                        || checkout.starts_with(&canonical_directory)
                    {
                        return Err("Keep the implementation subscription directory outside the project checkout".into());
                    }
                }
                UpstreamAuth::PiCodex {
                    directory,
                    helper: helper.into(),
                    project: project.clone(),
                }
            }
            _ => {
                return Err(
                    "Configure exactly one implementation model authentication method".into(),
                );
            }
        };
        Self::validated(
            settings,
            read_token(Path::new(&executor))?,
            upstream_auth,
            local,
        )
        .map(Some)
    }

    fn validated(
        settings: Settings,
        executor_token: String,
        upstream_auth: UpstreamAuth,
        local: bool,
    ) -> Outcome<Self> {
        if !central_id(&settings.executor_id)
            || !central_id(&settings.provider)
            || !central_id(&settings.version)
            || !valid_model(&settings.model)
            || !(1..=MAX_UNITS).contains(&settings.context_window)
            || !(16..=settings.context_window).contains(&settings.max_output_tokens)
        {
            return Err("Invalid implementation model gateway configuration".into());
        }
        let central = fixed_url(&settings.central_url, local, "/")?;
        let upstream = match &upstream_auth {
            UpstreamAuth::ApiKey(_) => fixed_url(&settings.upstream_url, local, "/v1/responses")?,
            UpstreamAuth::PiCodex {
                directory,
                helper,
                project,
            } => {
                if settings.upstream_url != CODEX_URL
                    || settings.provider != "openai-codex"
                    || !directory.is_absolute()
                    || !helper.is_absolute()
                    || !central_id(project)
                {
                    return Err("The implementation subscription needs its Codex endpoint, project and absolute credential paths".into());
                }
                Url::parse(CODEX_URL).expect("valid fixed Codex URL")
            }
        };
        Ok(Self {
            central,
            upstream,
            executor_id: settings.executor_id,
            executor_token,
            upstream_auth,
            provider: settings.provider,
            model: settings.model,
            version: settings.version,
            context_window: settings.context_window,
            max_output_tokens: settings.max_output_tokens,
        })
    }

    async fn central(
        &self,
        client: &Client,
        project: &str,
        id: &str,
        action: &str,
        payload: &Value,
    ) -> reqwest::Result<reqwest::Response> {
        let path = format!("/v1/project-executor/{project}/model-requests/{id}/{action}");
        let url = self.central.join(&path).expect("validated Central URL");
        client
            .put(url)
            .bearer_auth(&self.executor_token)
            .timeout(CENTRAL_TIMEOUT)
            .json(payload)
            .send()
            .await
    }

    async fn deliver_settlement(
        &self,
        client: &Client,
        settlements: &SettlementJournal,
        project: &str,
        id: &str,
        payload: &Value,
    ) -> bool {
        if !self
            .central(client, project, id, "settlement", payload)
            .await
            .is_ok_and(|response| response.status() == StatusCode::NO_CONTENT)
        {
            return false;
        }
        if let Err(error) = settlements.remove(id) {
            eprintln!("acknowledged model settlement: {error}");
        }
        true
    }

    pub(super) async fn retry_settlements(
        &self,
        client: &Client,
        settlements: &SettlementJournal,
    ) -> Outcome<()> {
        let records = settlements.pending(64)?;
        let mut results = stream::iter(records)
            .map(|record| async move {
                self.deliver_settlement(
                    client,
                    settlements,
                    &record.project,
                    &record.id,
                    &record.payload,
                )
                .await
            })
            .buffer_unordered(4);
        let mut pending = false;
        while let Some(accepted) = results.next().await {
            pending |= !accepted;
        }
        if pending {
            return Err("Central has not acknowledged every pending settlement".into());
        }
        Ok(())
    }
}

pub(super) async fn check_model(project: &str) -> Outcome<()> {
    if !central_id(project) {
        return Err("Set PIKA_PROJECT_ID to the Central project ID".into());
    }
    let settings =
        env::var_os(SETTINGS).ok_or("Implementation model gateway settings are required")?;
    let token =
        env::var_os(EXECUTOR_TOKEN).ok_or("An implementation executor token is required")?;
    let settings: Settings = serde_json::from_slice(&read_file(Path::new(&settings), 16_384)?)
        .map_err(|_| "Invalid implementation model gateway configuration")?;
    if !central_id(&settings.executor_id) {
        return Err("Invalid implementation executor ID".into());
    }
    let central = fixed_url(
        &settings.central_url,
        env::var(ALLOW_LOCAL).as_deref() == Ok("1"),
        "/",
    )?;
    let report_url = central.join(&format!("/v1/projects/{project}/executor/model-check"))?;
    let token = read_token(Path::new(&token))?;
    let client = http_client()?;
    let checked = tokio::time::timeout(Duration::from_secs(25), async {
        GatewayConfig::from_env()
            .map_err(|_| ProbeFailure::CONFIGURATION)?
            .ok_or(ProbeFailure::CONFIGURATION)?
            .probe(&client, project)
            .await
    })
    .await
    .unwrap_or(Err(ProbeFailure::UNAVAILABLE));
    let report = match &checked {
        Ok(()) => json!({ "executorId": settings.executor_id, "outcome": "passed" }),
        Err(failure) => json!({ "executorId": settings.executor_id, "outcome": "failed", "reason": failure.reason }),
    };
    let reported = client
        .post(report_url)
        .bearer_auth(token)
        .timeout(CENTRAL_TIMEOUT)
        .json(&report)
        .send()
        .await;
    if !reported.is_ok_and(|response| response.status() == StatusCode::NO_CONTENT) {
        if checked.is_ok() {
            return Err("Model check passed, but Central did not accept the report".into());
        }
        eprintln!("Central did not accept the model check report.");
    }
    checked.map_err(|failure| failure.detail)?;
    println!("Implementation model provider returned a response with usage.");
    Ok(())
}

fn is_provider_stream(response: &reqwest::Response) -> bool {
    response.status() == StatusCode::OK
        && response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/event-stream"))
}

pub(super) fn http_client() -> reqwest::Result<Client> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .no_proxy()
        .connect_timeout(CENTRAL_TIMEOUT)
        .read_timeout(Duration::from_secs(60))
        .build()
}

fn fixed_url(value: &str, local: bool, path: &str) -> Outcome<Url> {
    let url = Url::parse(value).map_err(|_| "Invalid implementation model gateway URL")?;
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || (local && url.scheme() == "http" && loopback))
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != path
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Implementation model gateway needs an HTTPS Central origin and an HTTPS /v1/responses endpoint".into());
    }
    Ok(url)
}

fn read_file(path: &Path, limit: u64) -> Outcome<Vec<u8>> {
    if !path.is_absolute() {
        return Err("Model gateway configuration and credential paths must be absolute".into());
    }
    let mut bytes = Vec::new();
    File::open(path)?.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err("Model gateway configuration or credential exceeds its size limit".into());
    }
    Ok(bytes)
}

fn read_token(path: &Path) -> Outcome<String> {
    let bytes = read_file(path, 4_096)?;
    let value = std::str::from_utf8(&bytes)
        .map_err(|_| "Invalid model gateway credential")?
        .trim();
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err("Invalid model gateway credential".into());
    }
    Ok(value.to_owned())
}

fn random_hex<const N: usize>() -> std::io::Result<String> {
    let mut random = [0; N];
    File::open("/dev/urandom")?.read_exact(&mut random)?;
    let mut result = Vec::with_capacity(N * 2);
    for byte in random {
        write!(&mut result, "{byte:02x}")?;
    }
    Ok(String::from_utf8(result).expect("hexadecimal ASCII"))
}

pub(super) struct Gateway {
    state: Arc<Session>,
    base_url: String,
    stop: watch::Sender<bool>,
    thread: Option<JoinHandle<()>>,
}

impl Gateway {
    pub(super) fn start(
        config: &GatewayConfig,
        project: &str,
        local_request_id: &str,
        instance: &str,
        session_id: &str,
        settlements: &Arc<SettlementJournal>,
    ) -> Outcome<Self> {
        if !central_id(project)
            || !valid_request_id(local_request_id)
            || !lower_hex(instance, 32)
            || !valid_session_id(local_request_id, session_id)
        {
            return Err("Invalid implementation model gateway scope".into());
        }
        Self::open(
            config,
            Some(Scope {
                project: project.to_owned(),
                local_request_id: local_request_id.to_owned(),
                instance: instance.to_owned(),
                session_id: session_id.to_owned(),
                settlements: settlements.clone(),
            }),
        )
    }

    pub(super) fn start_local(config: &GatewayConfig) -> Outcome<Self> {
        Self::open(config, None)
    }

    fn open(config: &GatewayConfig, scope: Option<Scope>) -> Outcome<Self> {
        if let UpstreamAuth::PiCodex { project, .. } = &config.upstream_auth
            && !scope
                .as_ref()
                .is_some_and(|scope| scope.project == *project)
        {
            return Err("The implementation subscription is authorized only for its configured Central project".into());
        }
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let base_url = format!("http://{}/v1", listener.local_addr()?);
        let client = http_client()?;
        let (stop, stopped) = watch::channel(false);
        let state = Arc::new(Session {
            config: config.clone(),
            scope,
            bearer: random_hex::<32>()?,
            client,
            hold: Mutex::new(None),
            unavailable: AtomicBool::new(false),
            active: Arc::new(Semaphore::new(1)),
            stopped: stopped.clone(),
        });
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let server = state.clone();
        let thread = thread::Builder::new()
            .name("implementation-model-gateway".into())
            .spawn(move || {
                runtime.block_on(async move {
                    let Ok(listener) = tokio::net::TcpListener::from_std(listener) else {
                        return;
                    };
                    let router = Router::new()
                        .route("/v1/responses", post(handle))
                        .with_state(server.clone());
                    tokio::select! {
                        _ = axum::serve(listener, router).into_future() => {},
                        _ = stopped_once(stopped) => {},
                    }
                    let _ = server.active.acquire().await;
                });
            })?;
        Ok(Self {
            state,
            base_url,
            stop,
            thread: Some(thread),
        })
    }

    pub(super) fn configure(&self, process: &mut Command) {
        process
            .env_remove(SETTINGS)
            .env_remove(EXECUTOR_TOKEN)
            .env_remove(UPSTREAM_TOKEN)
            .env_remove(SUBSCRIPTION_DIRECTORY)
            .env_remove(SUBSCRIPTION_HELPER)
            .env_remove(ALLOW_LOCAL)
            .env_remove("OPENAI_API_KEY")
            .env_remove("CODEX_API_KEY")
            .env_remove("OPENAI_BASE_URL")
            .env("NO_PROXY", "127.0.0.1")
            .env("no_proxy", "127.0.0.1")
            .env(CHILD_TOKEN, &self.state.bearer)
            .args([
                "-c",
                "model_provider=\"pika-implementation-gateway\"",
                "-c",
                "model_providers.pika-implementation-gateway.name=\"Pika Implementation Gateway\"",
                "-c",
                &format!(
                    "model_providers.pika-implementation-gateway.base_url={}",
                    quoted(&self.base_url)
                ),
                "-c",
                &format!(
                    "model_providers.pika-implementation-gateway.env_key={}",
                    quoted(CHILD_TOKEN)
                ),
                "-c",
                "model_providers.pika-implementation-gateway.wire_api=\"responses\"",
                "-c",
                "model_providers.pika-implementation-gateway.requires_openai_auth=false",
                "-c",
                "model_providers.pika-implementation-gateway.request_max_retries=0",
                "-c",
                "model_providers.pika-implementation-gateway.stream_max_retries=0",
                "-c",
                "model_providers.pika-implementation-gateway.supports_websockets=false",
                "--model",
                &self.state.config.model,
            ]);
    }

    pub(super) fn hold(&self) -> Option<String> {
        self.state.hold()
    }

    pub(super) fn project_pi_access(&self) -> Value {
        json!({"endpoint":format!("{}/responses", self.base_url),"token":self.state.bearer,
            "model":{"id":self.state.config.model,"contextWindow":self.state.config.context_window,
                "maxTokens":self.state.config.max_output_tokens}})
    }
}

impl Drop for Gateway {
    fn drop(&mut self) {
        let _ = self.stop.send(true);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

pub(super) fn valid_model(model: &str) -> bool {
    (1..=256).contains(&model.len())
        && model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"/:@-_.".contains(&byte))
}

pub(super) fn valid_request_id(value: &str) -> bool {
    value
        .strip_prefix("central-")
        .is_some_and(|id| lower_hex(id, 32))
}

fn valid_session_id(request: &str, session: &str) -> bool {
    let prefix = format!("task-{request}-");
    session.strip_prefix(&prefix).is_some_and(|tail| {
        tail.rsplit_once('-').is_some_and(|(role, nonce)| {
            matches!(
                role,
                "operator" | "implementation" | "correctness" | "tests"
            ) && lower_hex(nonce, 32)
        })
    })
}

fn central_id(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && !matches!(value, "." | "..")
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
}

fn lower_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn quoted(value: &str) -> String {
    serde_json::to_string(value).expect("string can always be serialized")
}

async fn stopped_once(mut signal: watch::Receiver<bool>) {
    let _ = signal.wait_for(|stopped| *stopped).await;
}

struct Scope {
    project: String,
    local_request_id: String,
    instance: String,
    session_id: String,
    settlements: Arc<SettlementJournal>,
}

struct Session {
    config: GatewayConfig,
    scope: Option<Scope>,
    bearer: String,
    client: Client,
    hold: Mutex<Option<String>>,
    unavailable: AtomicBool,
    active: Arc<Semaphore>,
    stopped: watch::Receiver<bool>,
}

impl Session {
    fn hold(&self) -> Option<String> {
        self.hold.lock().expect("model hold lock").clone()
    }

    fn local_response(&self) -> Option<Response> {
        if self.hold().is_some() {
            return Some(denied());
        }
        (self.unavailable.load(Ordering::Relaxed) || *self.stopped.borrow())
            .then(|| failure(StatusCode::BAD_GATEWAY))
    }

    fn settlement(
        scope: &Scope,
        executor_id: &str,
        usage: Option<Units>,
        timing: Option<ModelTiming>,
    ) -> Value {
        let mut payload = json!({
            "executorId": executor_id, "localInstance": scope.instance,
            "localRequestId": scope.local_request_id, "sessionId": scope.session_id, "usage": usage,
        });
        if let Some(timing) = timing {
            payload["telemetry"] = json!(timing);
        }
        payload
    }

    async fn settle(&self, id: &str, usage: Option<Units>, timing: Option<ModelTiming>) -> bool {
        let Some(scope) = &self.scope else {
            return true;
        };
        let payload = Self::settlement(scope, &self.config.executor_id, usage, timing);
        let recorded = match scope.settlements.record(id, &scope.project, &payload) {
            Ok(()) => true,
            Err(error) => {
                eprintln!("record model settlement: {error}");
                false
            }
        };
        let accepted = self
            .config
            .deliver_settlement(
                &self.client,
                &scope.settlements,
                &scope.project,
                id,
                &payload,
            )
            .await;
        if !accepted && !recorded {
            self.unavailable.store(true, Ordering::Relaxed);
        }
        accepted || recorded
    }
}

#[derive(Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Units {
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum ModelOutcome {
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelTiming {
    started_at_ms: u64,
    duration_ms: f64,
    outcome: ModelOutcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    first_output_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_output_ms: Option<f64>,
}

struct ProviderCall {
    started: Instant,
    started_at_ms: Option<u64>,
}

impl ProviderCall {
    fn start() -> Self {
        Self {
            started: Instant::now(),
            started_at_ms: crate::unix_ms().ok(),
        }
    }

    fn timing(
        &self,
        end: Instant,
        outcome: ModelOutcome,
        generation: Option<Generation>,
    ) -> Option<ModelTiming> {
        let elapsed_ms = |time: Instant| time.duration_since(self.started).as_secs_f64() * 1000.0;
        let (first_output_ms, last_output_ms) = match generation {
            Some(generation) => (
                Some(elapsed_ms(generation.first)),
                (generation.last > generation.first).then(|| elapsed_ms(generation.last)),
            ),
            None => (None, None),
        };
        Some(ModelTiming {
            started_at_ms: self.started_at_ms?,
            duration_ms: elapsed_ms(end),
            outcome,
            first_output_ms,
            last_output_ms,
        })
    }
}

#[derive(Clone, Copy)]
struct Generation {
    first: Instant,
    last: Instant,
}

enum Reservation {
    Accepted,
    Denied(String),
    Rejected,
    Uncertain,
}

async fn reserve(state: &Session, scope: &Scope, id: &str, estimate: Units) -> Reservation {
    match state.config.central(&state.client, &scope.project, id, "reservation", &json!({
        "executorId": state.config.executor_id, "localInstance": scope.instance,
        "localRequestId": scope.local_request_id, "sessionId": scope.session_id, "provider": state.config.provider, "model": state.config.model,
        "version": state.config.version, "estimate": estimate,
    })).await {
        Ok(response) => match response.status() {
            StatusCode::NO_CONTENT => Reservation::Accepted,
            StatusCode::PAYMENT_REQUIRED => read_quote(response).await.map_or(Reservation::Rejected, Reservation::Denied),
            status if status.is_server_error() => Reservation::Uncertain,
            _ => Reservation::Rejected,
        },
        Err(_) => Reservation::Uncertain,
    }
}

async fn read_quote(mut response: reqwest::Response) -> Option<String> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > 4096 {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    let quote: Value = serde_json::from_slice(&bytes).ok()?;
    let value = quote["requiredNanoUsd"].as_str()?;
    let numeric = value.parse::<i64>().ok()?;
    (numeric >= 0 && value == numeric.to_string()).then(|| value.to_owned())
}

fn failure(status: StatusCode) -> Response {
    (
        status,
        Json(json!({"error":{"message":"Implementation model gateway request failed."}})),
    )
        .into_response()
}

fn denied() -> Response {
    (StatusCode::PAYMENT_REQUIRED, Json(json!({"error":{
        "type":"insufficient_quota", "code":"insufficient_quota", "message":"Implementation model budget exceeded."
    }}))).into_response()
}

async fn handle(State(state): State<Arc<Session>>, request: Request) -> Response {
    let bearer = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.as_bytes().strip_prefix(b"Bearer "));
    if !bearer.is_some_and(|value| bool::from(value.ct_eq(state.bearer.as_bytes()))) {
        return failure(StatusCode::UNAUTHORIZED);
    }
    if let Some(response) = state.local_response() {
        return response;
    }
    let Ok(permit) = state.active.clone().try_acquire_owned() else {
        return failure(StatusCode::TOO_MANY_REQUESTS);
    };
    let bytes = tokio::select! {
        bytes = to_bytes(request.into_body(), MAX_REQUEST) => bytes.ok(),
        _ = stopped_once(state.stopped.clone()) => None,
    };
    let Some((payload, estimate)) =
        bytes.and_then(|bytes| validated_request(&bytes, &state.config))
    else {
        return failure(StatusCode::BAD_REQUEST);
    };
    let Ok(id) = random_hex::<16>() else {
        return failure(StatusCode::BAD_GATEWAY);
    };
    let (reply, result) = oneshot::channel();
    tokio::spawn(async move {
        let _permit = permit;
        relay(&state, &id, payload, estimate, reply).await;
    });
    result
        .await
        .unwrap_or_else(|_| failure(StatusCode::BAD_GATEWAY))
}

fn validated_request(bytes: &[u8], config: &GatewayConfig) -> Option<(Value, Units)> {
    let mut payload: Value = serde_json::from_slice(bytes).ok()?;
    let object = payload.as_object_mut()?;
    if object.get("stream")?.as_bool() != Some(true)
        || object.get("model")?.as_str() != Some(config.model.as_str())
        || !request_policy::accepts(object)
    {
        return None;
    }
    let output = match object.get("max_output_tokens") {
        Some(value) => value.as_u64()?,
        None => config.max_output_tokens,
    };
    let input = bytes.len() as u64;
    if !(16..=config.max_output_tokens).contains(&output) || input + output > config.context_window
    {
        return None;
    }
    object.insert("max_output_tokens".into(), Value::from(output));
    object.insert("store".into(), Value::Bool(false));
    Some((
        payload,
        Units {
            input,
            output,
            cache_read: 0,
            cache_write: 0,
        },
    ))
}

fn prepare_codex_request(payload: &mut Value) {
    let object = payload.as_object_mut().expect("validated model request");
    object.remove("client_metadata");
    object.remove("prompt_cache_key");
    let input = object.get_mut("input").expect("validated model input");
    if let Some(text) = input.as_str() {
        *input = json!([{"role":"user","content":text}]);
    }
    for item in input.as_array_mut().expect("normalized model input") {
        if item["role"] == "system" {
            item["role"] = json!("developer");
        }
    }
}

async fn relay(
    state: &Session,
    id: &str,
    payload: Value,
    estimate: Units,
    mut reply: oneshot::Sender<Response>,
) {
    if reply.is_closed() || *state.stopped.borrow() {
        return;
    }
    if let Some(scope) = &state.scope {
        match reserve(state, scope, id, estimate).await {
            Reservation::Accepted => {}
            Reservation::Denied(value) => {
                *state.hold.lock().expect("model hold lock") = Some(value);
                let _ = reply.send(denied());
                return;
            }
            Reservation::Uncertain => {
                state.unavailable.store(true, Ordering::Relaxed);
                let payload = Session::settlement(scope, &state.config.executor_id, None, None);
                let _ = state
                    .config
                    .central(&state.client, &scope.project, id, "settlement", &payload)
                    .await;
                let _ = reply.send(failure(StatusCode::BAD_GATEWAY));
                return;
            }
            Reservation::Rejected => {
                state.unavailable.store(true, Ordering::Relaxed);
                let _ = reply.send(failure(StatusCode::BAD_GATEWAY));
                return;
            }
        }
    }
    let subscription = matches!(&state.config.upstream_auth, UpstreamAuth::PiCodex { .. });
    let request = match state.config.provider_request(&state.client, payload).await {
        Ok(request) => request,
        Err(_) => {
            state.settle(id, Some(Units::default()), None).await;
            let _ = reply.send(failure(StatusCode::BAD_GATEWAY));
            return;
        }
    };
    let mut call = None;
    let upstream = tokio::select! {
        biased;
        _ = stopped_once(state.stopped.clone()) => None,
        _ = reply.closed() => None,
        result = async {
            call = Some(ProviderCall::start());
            request.send().await
        } => Some(result),
    };
    let outcome = if upstream.is_none() {
        ModelOutcome::Cancelled
    } else {
        ModelOutcome::Failed
    };
    let Some(mut upstream) = upstream.and_then(Result::ok).filter(is_provider_stream) else {
        let known_unused = call.is_none().then(Units::default);
        let timing = call.and_then(|call| call.timing(Instant::now(), outcome, None));
        state.settle(id, known_unused, timing).await;
        let _ = reply.send(failure(StatusCode::BAD_GATEWAY));
        return;
    };
    let call = call.expect("an upstream response follows a provider attempt");
    let (sender, receiver) = mpsc::channel::<Result<Bytes, std::io::Error>>(4);
    let body = Body::from_stream(stream::unfold(receiver, |mut receiver| async {
        receiver.recv().await.map(|item| (item, receiver))
    }));
    if reply
        .send(([(header::CONTENT_TYPE, "text/event-stream")], body).into_response())
        .is_err()
    {
        let timing = call.timing(Instant::now(), ModelOutcome::Cancelled, None);
        state.settle(id, None, timing).await;
        return;
    }
    let mut parser = Events {
        normalized: subscription.then(Vec::new),
        ..Default::default()
    };
    let mut sent = 0;
    let mut settled = false;
    let mut broken = false;
    let mut outcome = ModelOutcome::Failed;
    loop {
        let chunk = tokio::select! {
            biased;
            _ = stopped_once(state.stopped.clone()) => { outcome = ModelOutcome::Cancelled; break; },
            _ = sender.closed() => { outcome = ModelOutcome::Cancelled; break; },
            result = upstream.chunk() => result,
        };
        let chunk = match chunk {
            Ok(Some(chunk)) => chunk,
            Ok(None) => {
                broken = !settled;
                break;
            }
            Err(_) => {
                broken = true;
                break;
            }
        };
        sent += chunk.len();
        if sent > MAX_STREAM {
            broken = true;
            break;
        }
        let parsed = parser.push(&chunk, Instant::now());
        if !settled && let Some(terminal) = parser.terminal.take() {
            settled = true;
            let timing = call.timing(terminal.observed_at, terminal.outcome, parser.generation);
            if !state.settle(id, terminal.usage, timing).await {
                broken = true;
                break;
            }
        }
        if parsed.is_err() {
            broken = true;
            break;
        }
        let chunk = match parser.normalized.as_mut() {
            Some(frames) if frames.is_empty() => continue,
            Some(frames) => Bytes::from(std::mem::take(frames)),
            None => chunk,
        };
        let delivered = tokio::select! {
            _ = stopped_once(state.stopped.clone()) => false,
            result = sender.send(Ok(chunk)) => result.is_ok(),
        };
        if !delivered {
            outcome = ModelOutcome::Cancelled;
            break;
        }
    }
    drop(upstream);
    if !settled {
        let timing = call.timing(Instant::now(), outcome, parser.generation);
        state.settle(id, None, timing).await;
    }
    if broken {
        let error =
            std::io::Error::other("Implementation model stream ended before a valid completion");
        let _ = sender.try_send(Err(error));
    }
}

#[derive(Default)]
struct Events {
    line: Vec<u8>,
    data: Vec<u8>,
    terminal: Option<Terminal>,
    completed: bool,
    generation: Option<Generation>,
    normalized: Option<Vec<u8>>,
}

struct Terminal {
    outcome: ModelOutcome,
    usage: Option<Units>,
    observed_at: Instant,
}

impl Events {
    fn push(&mut self, chunk: &[u8], observed_at: Instant) -> Result<(), ()> {
        for segment in chunk.split_inclusive(|byte| *byte == b'\n') {
            if self.line.len() + segment.len() > MAX_EVENT {
                return Err(());
            }
            self.line.extend_from_slice(segment);
            if segment.ends_with(b"\n") {
                self.parse_line(observed_at)?;
                self.line.clear();
            }
        }
        Ok(())
    }

    fn parse_line(&mut self, observed_at: Instant) -> Result<(), ()> {
        let line = self.line.trim_ascii_end();
        if line.is_empty() {
            if !self.data.is_empty() && self.data != b"[DONE]" {
                let mut value: Value = serde_json::from_slice(&self.data).map_err(|_| ())?;
                if let Some(frames) = &mut self.normalized {
                    normalize_codex_event(&mut value)?;
                    frames.extend_from_slice(b"data: ");
                    serde_json::to_writer(&mut *frames, &value).map_err(|_| ())?;
                    frames.extend_from_slice(b"\n\n");
                }
                let kind = value["type"].as_str();
                let outcome = match kind {
                    Some("response.completed") if value["response"]["status"] == "cancelled" => {
                        Some(ModelOutcome::Cancelled)
                    }
                    Some("response.completed") => Some(ModelOutcome::Succeeded),
                    Some("response.incomplete" | "response.failed") => Some(ModelOutcome::Failed),
                    _ => None,
                };
                if let Some(outcome) = outcome {
                    if self.completed {
                        return Err(());
                    }
                    self.completed = true;
                    self.terminal = Some(Terminal {
                        outcome,
                        usage: usage(&value["response"]["usage"]),
                        observed_at,
                    });
                } else if !self.completed
                    && matches!(
                        kind,
                        Some(
                            "response.output_text.delta"
                                | "response.refusal.delta"
                                | "response.function_call_arguments.delta"
                                | "response.custom_tool_call_input.delta"
                                | "response.reasoning_text.delta"
                                | "response.reasoning_summary_text.delta"
                        )
                    )
                    && value["delta"]
                        .as_str()
                        .is_some_and(|delta| !delta.is_empty())
                {
                    self.generation
                        .get_or_insert(Generation {
                            first: observed_at,
                            last: observed_at,
                        })
                        .last = observed_at;
                }
            }
            self.data.clear();
        } else if let Some(data) = line.strip_prefix(b"data:") {
            let data = data.strip_prefix(b" ").unwrap_or(data);
            if self.data.len() + data.len() + 1 > MAX_EVENT {
                return Err(());
            }
            if !self.data.is_empty() {
                self.data.push(b'\n');
            }
            self.data.extend_from_slice(data);
        }
        Ok(())
    }
}

fn normalize_codex_event(value: &mut Value) -> Result<(), ()> {
    match value["type"].as_str().ok_or(())? {
        "response.done" => {
            let kind = match value["response"]["status"].as_str() {
                Some("completed" | "cancelled") => "response.completed",
                Some("incomplete") => "response.incomplete",
                Some("failed") => "response.failed",
                _ => return Err(()),
            };
            value["type"] = json!(kind);
        }
        "error" => *value = json!({"type":"response.failed"}),
        _ => {}
    }
    if value["type"] == "response.failed" {
        *value = json!({"type":"response.failed","response":{"status":"failed","usage":value["response"]["usage"]}});
    }
    Ok(())
}

fn usage(value: &Value) -> Option<Units> {
    let input = value.get("input_tokens")?.as_u64()?;
    let output = value.get("output_tokens")?.as_u64()?;
    let cache_read = match value.pointer("/input_tokens_details/cached_tokens") {
        Some(cached) => cached.as_u64()?,
        None => 0,
    };
    if input > MAX_UNITS || output > MAX_UNITS || cache_read > input {
        return None;
    }
    Some(Units {
        input: input - cache_read,
        output,
        cache_read,
        cache_write: 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::Path as RoutePath,
        http::{HeaderMap, Method},
        routing::put,
    };
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::AtomicBool;
    use tokio::sync::Notify;

    const SCOPED_REQUEST: &str = "central-55ca0000000028b70000000000000000";
    const INSTANCE: &str = "d713aa2b000028b70000000000000000";
    const SESSION: &str =
        "task-central-55ca0000000028b70000000000000000-tests-d713aa2b000028b70000000000000000";
    const WORK: &str = "pika";
    const DELTA: &str =
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"private text\"}\r\n\r\n";
    const TOOL_DELTA: &str = "data: {\"type\":\"response.function_call_arguments.delta\",\"delta\":\"private arguments\"}\r\n\r\n";
    const TERMINAL_HEAD: &str =
        "event: response.completed\r\ndata: {\"type\":\"response.completed\",\r\n";
    const TERMINAL_TAIL: &str = "data: \"response\":{\"usage\":{\"input_tokens\":37,\"output_tokens\":17,\"input_tokens_details\":{\"cached_tokens\":9}}}}\r\n\r\n";
    const INCOMPLETE: &str =
        "data: {\"type\":\"response.incomplete\",\"response\":{\"usage\":null}}\r\n\r\n";
    const CODEX_DONE: &str = "event: response.done\r\ndata: {\"type\":\"response.done\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":37,\"output_tokens\":17,\"input_tokens_details\":{\"cached_tokens\":9}}}}\r\n\r\n";

    #[derive(Clone, Debug, PartialEq)]
    struct Call {
        path: String,
        bearer: String,
        body: Value,
    }

    #[derive(Default)]
    struct Fixture {
        directory: Option<std::path::PathBuf>,
        calls: Mutex<Vec<Call>>,
        denied: AtomicBool,
        reservation_uncertain: AtomicBool,
        incomplete: AtomicBool,
        subscription: bool,
        release: Notify,
        finish: Notify,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            if let Some(directory) = &self.directory {
                let _ = std::fs::remove_dir_all(directory);
            }
        }
    }

    impl Fixture {
        fn push(&self, path: String, headers: HeaderMap, body: Value) {
            let bearer = headers[header::AUTHORIZATION].to_str().unwrap().to_owned();
            self.calls.lock().unwrap().push(Call { path, bearer, body });
        }

        fn calls(&self) -> Vec<Call> {
            self.calls.lock().unwrap().clone()
        }
    }

    async fn central_fixture(
        State(state): State<Arc<Fixture>>,
        RoutePath((project, id, action)): RoutePath<(String, String, String)>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> Response {
        state.push(format!("{project}/{id}/{action}"), headers, body);
        if action == "reservation" && state.denied.load(Ordering::Relaxed) {
            (
                StatusCode::PAYMENT_REQUIRED,
                Json(json!({"requiredNanoUsd":"9007199254740993"})),
            )
                .into_response()
        } else if action == "reservation" && state.reservation_uncertain.load(Ordering::Relaxed) {
            StatusCode::SERVICE_UNAVAILABLE.into_response()
        } else {
            StatusCode::NO_CONTENT.into_response()
        }
    }

    async fn provider_fixture(
        State(state): State<Arc<Fixture>>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> Response {
        if state.subscription {
            assert_eq!(headers["chatgpt-account-id"], "fixture-account");
            assert_eq!(headers["originator"], "pi");
        }
        state.push("upstream".into(), headers, body);
        let body = Body::from_stream(stream::unfold((0, state), |(edge, state)| async move {
            let line = match edge {
                0 => DELTA,
                1 => {
                    state.release.notified().await;
                    TOOL_DELTA
                }
                2 => {
                    state.finish.notified().await;
                    if state.incomplete.load(Ordering::Relaxed) {
                        INCOMPLETE
                    } else if state.subscription {
                        CODEX_DONE
                    } else {
                        TERMINAL_HEAD
                    }
                }
                3 if !state.subscription && !state.incomplete.load(Ordering::Relaxed) => {
                    TERMINAL_TAIL
                }
                _ => return None,
            };
            Some((
                Ok::<_, std::convert::Infallible>(Bytes::from_static(line.as_bytes())),
                (edge + 1, state),
            ))
        }));
        ([(header::CONTENT_TYPE, "text/event-stream")], body).into_response()
    }

    async fn gateway_fixture() -> (Arc<Fixture>, Gateway, tokio::task::JoinHandle<()>) {
        gateway_fixture_with_subscription(false).await
    }

    async fn gateway_fixture_with_subscription(
        subscription: bool,
    ) -> (Arc<Fixture>, Gateway, tokio::task::JoinHandle<()>) {
        let directory = env::temp_dir().join(format!(
            "pika-model-gateway-{}",
            random_hex::<16>().unwrap()
        ));
        std::fs::create_dir(&directory).unwrap();
        let settlements = Arc::new(SettlementJournal::new(&directory));
        let mut fixture = Fixture::default();
        fixture.directory = Some(directory.clone());
        fixture.subscription = subscription;
        let fixture = Arc::new(fixture);
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route(
                "/v1/project-executor/{project}/model-requests/{id}/{action}",
                put(central_fixture),
            )
            .route("/v1/responses", post(provider_fixture))
            .with_state(fixture.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let authentication = if subscription {
            Authentication::PiCodex {
                project: WORK.into(),
            }
        } else {
            Authentication::ApiKey
        };
        let settings = Settings {
            central_url: origin.clone(),
            upstream_url: if subscription {
                CODEX_URL.into()
            } else {
                format!("{origin}/v1/responses")
            },
            executor_id: "executor-1".into(),
            provider: if subscription {
                "openai-codex".into()
            } else {
                "fixture".into()
            },
            model: "gpt-6.2-sol".into(),
            version: "v1".into(),
            context_window: 100_000,
            max_output_tokens: 2048,
            authentication,
        };
        let auth = if subscription {
            let helper = directory.join("fixture-helper");
            std::fs::write(&helper, "#!/bin/sh\nprintf '%s' '{\"token\":\"fixture-oauth\",\"account\":\"fixture-account\"}'\n").unwrap();
            std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
            UpstreamAuth::PiCodex {
                helper,
                directory,
                project: WORK.into(),
            }
        } else {
            UpstreamAuth::ApiKey("provider-secret".into())
        };
        let mut config =
            GatewayConfig::validated(settings, "central-secret".into(), auth, true).unwrap();
        if subscription {
            assert_eq!(config.upstream.as_str(), CODEX_URL);
            assert!(Gateway::start_local(&config).is_err());
            assert!(
                Gateway::start(
                    &config,
                    "other",
                    SCOPED_REQUEST,
                    INSTANCE,
                    SESSION,
                    &settlements
                )
                .is_err()
            );
            config.upstream = Url::parse(&format!("{origin}/v1/responses")).unwrap();
        }
        let gateway = Gateway::start(
            &config,
            WORK,
            SCOPED_REQUEST,
            INSTANCE,
            SESSION,
            &settlements,
        )
        .unwrap();
        (fixture, gateway, server)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn subscription_responses_are_scoped_and_settled_with_native_terminal_events() {
        let (fixture, gateway, server) = gateway_fixture_with_subscription(true).await;
        fixture.release.notify_one();
        fixture.finish.notify_one();
        let response = stream_request(&gateway).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let events = response.text().await.unwrap();
        assert!(events.contains(r#""type":"response.completed""#));
        assert!(!events.contains("response.done"));
        assert!(!events.contains("fixture-oauth"));
        let calls = fixture.calls();
        assert_eq!(calls.len(), 3);
        assert!(calls[0].path.ends_with("/reservation"));
        assert_eq!(calls[0].body["provider"], "openai-codex");
        assert_eq!(calls[1].bearer, "Bearer fixture-oauth");
        assert_eq!(
            calls[1].body["input"],
            json!([{"role":"user","content":"private prompt"}])
        );
        assert_eq!(calls[1].body["store"], false);
        assert!(calls[2].path.ends_with("/settlement"));
        assert_eq!(
            calls[2].body["usage"],
            json!({"input":28,"output":17,"cacheRead":9,"cacheWrite":0})
        );
        assert_eq!(calls[2].body["telemetry"]["outcome"], "succeeded");
        drop(gateway);
        server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn subscription_probe_checks_only_the_configured_project() {
        let (fixture, gateway, server) = gateway_fixture_with_subscription(true).await;
        let client = http_client().unwrap();
        let config = &gateway.state.config;
        assert!(config.probe(&client, "other").await.is_err());
        assert!(fixture.calls().is_empty());

        fixture.release.notify_one();
        fixture.finish.notify_one();
        config.probe(&client, WORK).await.unwrap();

        let calls = fixture.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].path, "upstream");
        assert_eq!(calls[0].bearer, "Bearer fixture-oauth");
        assert_eq!(
            calls[0].body["input"],
            json!([{"role":"user","content":"Verify model access."}])
        );
        assert_eq!(calls[0].body["store"], false);
        drop(gateway);
        server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn failed_subscription_authorization_releases_the_reservation_at_zero_usage() {
        let (fixture, gateway, server) = gateway_fixture_with_subscription(true).await;
        let helper = fixture.directory.as_ref().unwrap().join("fixture-helper");
        std::fs::write(helper, "#!/bin/sh\nexit 1\n").unwrap();
        let response = stream_request(&gateway).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        let calls = fixture.calls();
        assert_eq!(calls.len(), 2);
        assert!(calls[0].path.ends_with("/reservation"));
        assert!(calls[1].path.ends_with("/settlement"));
        assert_eq!(
            calls[1].body["usage"],
            json!({"input":0,"output":0,"cacheRead":0,"cacheWrite":0})
        );
        assert!(calls[1].body.get("telemetry").is_none());
        drop(gateway);
        server.abort();
    }

    fn local_request(gateway: &Gateway) -> reqwest::RequestBuilder {
        Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap()
            .request(Method::POST, format!("{}/responses", gateway.base_url))
    }

    fn stream_request(gateway: &Gateway) -> reqwest::RequestBuilder {
        local_request(gateway)
            .bearer_auth(&gateway.state.bearer)
            .json(&json!({
                "model":"gpt-6.2-sol", "stream":true, "input":"private prompt",
            }))
    }

    fn take_timing(body: &mut Value, outcome: &str, first: bool, last: bool) {
        let timing = body.as_object_mut().unwrap().remove("telemetry").unwrap();
        let mut fields = vec!["durationMs", "outcome", "startedAtMs"];
        let duration = timing["durationMs"].as_f64().unwrap();
        assert_eq!(timing["outcome"], outcome);
        assert!((0.0..5_000.0).contains(&duration));
        assert!((1..=crate::unix_ms().unwrap()).contains(&timing["startedAtMs"].as_u64().unwrap()));
        if first {
            fields.push("firstOutputMs");
            assert!((0.0..=duration).contains(&timing["firstOutputMs"].as_f64().unwrap()));
        }
        if last {
            fields.push("lastOutputMs");
            let last = timing["lastOutputMs"].as_f64().unwrap();
            assert!(last > timing["firstOutputMs"].as_f64().unwrap() && last < duration);
        }
        fields.sort_unstable();
        assert_eq!(
            timing.as_object().unwrap().keys().collect::<Vec<_>>(),
            fields
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reserves_before_the_provider_and_streams_raw_frames_until_usage_is_settled() {
        let (fixture, gateway, server) = gateway_fixture().await;
        let unauthorized = local_request(&gateway)
            .bearer_auth("wrong")
            .send()
            .await
            .unwrap();
        assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
        let nonstream = local_request(&gateway)
            .bearer_auth(&gateway.state.bearer)
            .json(&json!({"model":"gpt-6.2-sol","stream":false}))
            .send()
            .await
            .unwrap();
        assert_eq!(nonstream.status(), StatusCode::BAD_REQUEST);
        assert!(fixture.calls().is_empty());

        let mut headers = gateway::configured_child(&gateway);
        assert_eq!(headers.remove(CHILD_TOKEN).unwrap(), gateway.state.bearer);
        assert_eq!(headers.remove(UPSTREAM_TOKEN).unwrap(), "");
        assert_eq!(headers.remove(EXECUTOR_TOKEN).unwrap(), "");

        let mut first_id = None;
        for _ in 0..2 {
            let mut response = stream_request(&gateway)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
            let first = response.chunk().await.unwrap().unwrap();
            assert_eq!(first, DELTA);
            let [reserved, provider] = &fixture.calls()[fixture.calls().len() - 2..] else {
                unreachable!()
            };
            assert_eq!(provider.path, "upstream");
            assert_eq!(provider.bearer, "Bearer provider-secret");
            assert_eq!(
                provider.body,
                json!({"model":"gpt-6.2-sol","stream":true,"input":"private prompt","max_output_tokens":2048,"store":false})
            );
            let id = reserved.path.split('/').nth(1).unwrap();
            assert!(lower_hex(id, 32));
            assert_ne!(first_id.as_deref(), Some(id));
            first_id = Some(id.to_owned());
            assert_eq!(reserved.path, format!("{WORK}/{id}/reservation"));
            assert_eq!(reserved.bearer, "Bearer central-secret");
            assert_eq!(
                reserved.body,
                json!({
                    "executorId":"executor-1","localInstance":INSTANCE,"localRequestId":SCOPED_REQUEST,"sessionId":SESSION,
                    "provider":"fixture","model":"gpt-6.2-sol","version":"v1",
                    "estimate":{"input":r#"{"input":"private prompt","model":"gpt-6.2-sol","stream":true}"#.len(),
                                "output":2048,"cacheRead":0,"cacheWrite":0}
                })
            );
            fixture.release.notify_one();
            assert_eq!(response.chunk().await.unwrap().unwrap(), TOOL_DELTA);
            fixture.finish.notify_one();
            assert_eq!(
                response.bytes().await.unwrap(),
                format!("{TERMINAL_HEAD}{TERMINAL_TAIL}")
            );
            let mut settled = fixture.calls().last().unwrap().clone();
            assert_eq!(settled.path, format!("{WORK}/{id}/settlement"));
            assert_eq!(settled.bearer, "Bearer central-secret");
            take_timing(&mut settled.body, "succeeded", true, true);
            assert_eq!(
                settled.body,
                json!({
                    "executorId":"executor-1","localInstance":INSTANCE,"localRequestId":SCOPED_REQUEST,"sessionId":SESSION,
                    "usage":{"input":28,"output":17,"cacheRead":9,"cacheWrite":0}
                })
            );
        }
        assert_eq!(gateway.hold(), None);
        drop(gateway);
        server.abort();
    }

    mod gateway {
        use super::*;

        pub(super) fn configured_child(
            gateway: &Gateway,
        ) -> std::collections::BTreeMap<String, String> {
            let mut child = Command::new("codex");
            gateway.configure(&mut child);
            let args = child
                .get_args()
                .map(|arg| arg.to_str().unwrap())
                .collect::<Vec<_>>()
                .join(" ");
            assert!(args.contains(&gateway.base_url));
            assert!(args.contains("wire_api=\"responses\""));
            assert!(!args.contains(&gateway.state.bearer));
            child
                .get_envs()
                .map(|(key, value)| {
                    (
                        key.to_string_lossy().into_owned(),
                        value.unwrap_or_default().to_string_lossy().into_owned(),
                    )
                })
                .collect()
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn budget_hold_prevents_upstream_and_latches_across_calls() {
        let (fixture, gateway, server) = gateway_fixture().await;
        fixture.denied.store(true, Ordering::Relaxed);
        for _ in 0..2 {
            let response = stream_request(&gateway).send().await.unwrap();
            assert_eq!(response.status(), StatusCode::PAYMENT_REQUIRED);
            let body = response.json::<Value>().await.unwrap();
            assert_eq!(body["error"]["code"], "insufficient_quota");
        }
        assert_eq!(gateway.hold().as_deref(), Some("9007199254740993"));
        let calls = fixture.calls();
        assert_eq!(calls.len(), 1);
        assert!(calls[0].path.ends_with("/reservation"));
        drop(gateway);
        server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn gateway_drop_stops_an_inflight_provider_and_settles_uncertain_usage() {
        let (fixture, gateway, server) = gateway_fixture().await;
        let mut response = stream_request(&gateway).send().await.unwrap();
        assert_eq!(response.chunk().await.unwrap().unwrap(), DELTA);
        drop(gateway);
        let calls = fixture.calls();
        assert_eq!(calls.len(), 3);
        assert!(calls[2].path.ends_with("/settlement"));
        assert_eq!(calls[2].body["usage"], Value::Null);
        take_timing(&mut calls[2].body.clone(), "cancelled", true, false);
        server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_incomplete_response_with_null_usage_still_reports_failed_timing() {
        let (fixture, gateway, server) = gateway_fixture().await;
        fixture.incomplete.store(true, Ordering::Relaxed);
        let mut response = stream_request(&gateway).send().await.unwrap();
        assert_eq!(response.chunk().await.unwrap().unwrap(), DELTA);
        fixture.release.notify_one();
        assert_eq!(response.chunk().await.unwrap().unwrap(), TOOL_DELTA);
        fixture.finish.notify_one();
        assert_eq!(response.bytes().await.unwrap(), INCOMPLETE);
        let mut settled = fixture.calls().pop().unwrap();
        assert_eq!(settled.body["usage"], Value::Null);
        take_timing(&mut settled.body, "failed", true, true);
        drop(gateway);
        server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn uncertain_reservation_without_a_provider_request_settles_without_timing() {
        let (fixture, gateway, server) = gateway_fixture().await;
        fixture.reservation_uncertain.store(true, Ordering::Relaxed);
        let response = stream_request(&gateway).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        let calls = fixture.calls();
        assert_eq!(calls.len(), 2);
        assert!(calls[0].path.ends_with("/reservation"));
        assert!(calls[1].path.ends_with("/settlement"));
        assert!(calls[1].body.get("telemetry").is_none());
        assert_eq!(calls[1].body["usage"], Value::Null);
        drop(gateway);
        server.abort();
    }

    #[test]
    fn cancelled_codex_terminal_event_preserves_reported_usage() {
        let mut events = Events {
            normalized: Some(Vec::new()),
            ..Events::default()
        };
        events.push(
            b"data: {\"type\":\"response.done\",\"response\":{\"status\":\"cancelled\",\"usage\":{\"input_tokens\":2,\"output_tokens\":1}}}\r\n\r\n",
            Instant::now(),
        ).unwrap();
        let terminal = events.terminal.unwrap();
        assert!(matches!(terminal.outcome, ModelOutcome::Cancelled));
        assert_eq!(terminal.usage.unwrap().output, 1);
        assert!(
            String::from_utf8(events.normalized.unwrap())
                .unwrap()
                .contains(r#""type":"response.completed""#)
        );
    }

    #[test]
    fn sse_parser_bounds_frames_and_handles_chunk_boundaries() {
        let mut parser = Events::default();
        let event = format!(
            "data: {{\"type\":\"response.output_text.delta\",\"delta\":\"\"}}\n\ndata: {{\"type\":\"response.output_text.done\",\"text\":\"ignored\"}}\n\n{TERMINAL_HEAD}{TERMINAL_TAIL}"
        );
        let now = Instant::now();
        for byte in event.as_bytes() {
            parser.push(&[*byte], now).unwrap();
        }
        assert!(parser.generation.is_none());
        assert_eq!(parser.terminal.take().unwrap().usage.unwrap().cache_read, 9);
        assert!(parser.push(event.as_bytes(), now).is_err());
        assert!(
            Events::default()
                .push(&vec![b'a'; MAX_EVENT + 1], now)
                .is_err()
        );
    }
}
