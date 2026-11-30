use super::{Web, error_response, json_response};
use crate::{
    Cancellation, Outcome,
    cancellation::OutputLimitExceeded,
    implementation::{digest, remote_review},
    project, valid_id,
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
    response::Response,
};
use reqwest::{Client, Method, RequestBuilder, Url, header::CONTENT_TYPE, redirect::Policy};
use serde_json::{Value, json};
use std::{env, fs, path::PathBuf, sync::Arc, time::Duration};

enum ReviewSource {
    Snapshot(PathBuf),
    PatchOnly,
    Unavailable,
}

pub(super) struct Central {
    client: Client,
    origin: Url,
    project: String,
    token: String,
    source: ReviewSource,
}

impl Central {
    pub(super) fn configure() -> Outcome<Option<Self>> {
        let (origin, project, token_file) = match (
            env::var("PIKA_CENTRAL_URL").ok(),
            env::var("PIKA_CENTRAL_PROJECT").ok(),
            env::var_os("PIKA_ADMIN_TOKEN_FILE"),
        ) {
            (None, None, None) => return Ok(None),
            (Some(origin), Some(project), Some(token_file)) => (origin, project, token_file),
            _ => return Err("Central reviews require PIKA_CENTRAL_URL, PIKA_CENTRAL_PROJECT and PIKA_ADMIN_TOKEN_FILE".into()),
        };
        let origin = Url::parse(&origin)?;
        let loopback = matches!(origin.host_str(), Some("127.0.0.1" | "[::1]"));
        let local_http = loopback
            && origin.scheme() == "http"
            && env::var("PIKA_CENTRAL_ALLOW_LOOPBACK_HTTP").as_deref() == Ok("1");
        if !(origin.scheme() == "https" || local_http)
            || origin.host().is_none()
            || !origin.username().is_empty()
            || origin.password().is_some()
            || origin.path() != "/"
            || origin.query().is_some()
            || origin.fragment().is_some()
            || !valid_id(&project)
        {
            return Err("Central reviews require an HTTPS origin and a valid project ID".into());
        }
        let token = fs::read_to_string(token_file)?.trim().to_owned();
        if token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("Invalid Central administrator token".into());
        }
        let client = Client::builder()
            .timeout(Duration::from_secs(8))
            .redirect(Policy::none())
            .build()?;
        let source = match remote_review::configured_executable() {
            Ok(Some(path)) => ReviewSource::Snapshot(path),
            Ok(None) if env::var("PIKA_CENTRAL_WEB_ALLOW_PATCH_ONLY").as_deref() == Ok("1") => {
                ReviewSource::PatchOnly
            }
            Ok(None) => ReviewSource::Unavailable,
            Err(error) => {
                eprintln!("configure local review baseline: {error}");
                ReviewSource::Unavailable
            }
        };
        Ok(Some(Self {
            client,
            origin,
            project,
            token,
            source,
        }))
    }

    async fn request(
        &self,
        path: &str,
        body: Option<Value>,
    ) -> Result<(StatusCode, Value), Response> {
        let method = if body.is_some() {
            Method::POST
        } else {
            Method::GET
        };
        self.send(method, path, body).await
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<(StatusCode, Value), Response> {
        let url = self.origin.join(path).expect("valid Central API path");
        let request = self.client.request(method, url);
        let request = match body {
            Some(value) => request.json(&value),
            None => request,
        };
        let response = self.checked_request(request).await?;
        let status = response.status();
        let bytes = response
            .bytes()
            .await
            .map_err(|_| error_response(502, "Central returned an invalid review response."))?;
        let value = if status == StatusCode::ACCEPTED && bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .map_err(|_| error_response(502, "Central returned an invalid review response."))?
        };
        Ok((status, value))
    }

    async fn checked_request(
        &self,
        request: RequestBuilder,
    ) -> Result<reqwest::Response, Response> {
        let response = request
            .bearer_auth(&self.token)
            .send()
            .await
            .map_err(|_| error_response(502, "Central review service is unavailable."))?;
        let status = response.status();
        if status == StatusCode::NOT_FOUND {
            return Err(error_response(404, "Review not found."));
        }
        if status == StatusCode::CONFLICT {
            return Err(error_response(
                409,
                "The review conflicts with an existing submission or state.",
            ));
        }
        if status == StatusCode::BAD_REQUEST {
            return Err(error_response(400, "Central rejected the review request."));
        }
        if !status.is_success() {
            return Err(error_response(
                502,
                "Central could not process the review request.",
            ));
        }
        Ok(response)
    }

    async fn upload_snapshot(&self, snapshot: String) -> Result<String, Response> {
        let sha256 = digest(&snapshot);
        let path = format!("/v1/projects/{}/review-snapshots/{sha256}", self.project);
        let url = self
            .origin
            .join(&path)
            .expect("valid Central snapshot path");
        self.checked_request(
            self.client
                .put(url)
                .header(CONTENT_TYPE, "application/json")
                .body(snapshot),
        )
        .await?;
        Ok(sha256)
    }

    async fn import_issue(&self, id: &str, issue: &Value) -> Result<(), Response> {
        let project = format!("/v1/projects/{}", self.project);
        self.create_if_missing(&project, json!({"name":self.project}))
            .await?;
        let requirements = issue.get("acceptedRequirements").unwrap_or(issue);
        let description = requirements["goal"]
            .as_str()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| issue["title"].as_str().unwrap_or(id));
        self.create_if_missing(&format!("{project}/issues/{id}"), json!({
            "title":issue["title"],"description":description,"criteria":requirements["criteria"].as_str().unwrap_or(""),
        })).await
    }

    async fn create_if_missing(&self, path: &str, body: Value) -> Result<(), Response> {
        match self.send(Method::PUT, path, Some(body)).await {
            Ok(_) => Ok(()),
            Err(response) if response.status() == StatusCode::CONFLICT => Ok(()),
            Err(response) => Err(response),
        }
    }
}

async fn load_issue(web: &Arc<Web>, id: &str) -> Result<Value, Response> {
    if !valid_id(id) {
        return Err(error_response(404, "Issue not found."));
    }
    let app = web.app.clone();
    let id = id.to_owned();
    match tokio::task::spawn_blocking(move || app.database.issue(&id).map_err(|_| ())).await {
        Ok(Ok(Some(issue))) => Ok(issue),
        Ok(Ok(None)) => Err(error_response(404, "Issue not found.")),
        _ => Err(error_response(500, "Could not load issue.")),
    }
}

pub(super) async fn list(State(web): State<Arc<Web>>, Path(issue): Path<String>) -> Response {
    if let Err(response) = load_issue(&web, &issue).await {
        return response;
    }
    let Some(central) = &web.app.central else {
        return json_response(200, json!({"enabled":false,"reviews":[]}));
    };
    let path = format!("/v1/reviews?project={}&issue={issue}", central.project);
    match central.request(&path, None).await {
        Ok((_, reviews)) => json_response(200, json!({"enabled":true,"reviews":reviews})),
        Err(response) => response,
    }
}

pub(super) async fn submit(
    State(web): State<Arc<Web>>,
    Path(issue): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let local = match load_issue(&web, &issue).await {
        Ok(local) => local,
        Err(response) => return response,
    };
    let Some(central) = &web.app.central else {
        return error_response(404, "Central reviews are unavailable.");
    };
    let request_id = body["requestId"].as_str().unwrap_or("");
    let prompt = body["prompt"].as_str().unwrap_or("").trim();
    let id = format!("issue-{issue}-{request_id}");
    if !valid_id(request_id) || !valid_id(&id) || prompt.is_empty() || prompt.len() > 8192 {
        return error_response(400, "A review request ID and instructions are required.");
    }
    let Some(criteria) = review_criteria(&body) else {
        return error_response(
            400,
            "Provide up to eight distinct nonempty acceptance criteria of at most 512 bytes each.",
        );
    };
    let source_only = match body.get("sourceOnly") {
        None => false,
        Some(Value::Bool(selected)) => *selected,
        Some(_) => return error_response(400, "Invalid source-only review option."),
    };
    let path = format!("/v1/reviews/{id}");
    match central.request(&path, None).await {
        Ok((_, review))
            if belongs(central, &review, &issue)
                && review["prompt"] == prompt
                && review["sourceOnly"].as_bool().unwrap_or(false) == source_only
                && same_review_criteria(&review, &criteria) =>
        {
            if let Err(response) = central.import_issue(&issue, &local).await {
                return response;
            }
            return json_response(200, json!({"id":id}));
        }
        Ok(_) => return error_response(409, "The review ID is already in use."),
        Err(response) if response.status() == StatusCode::NOT_FOUND => {}
        Err(response) => return response,
    }
    let app = web.app.clone();
    let captured = tokio::task::spawn_blocking(move || {
        let cancellation = Cancellation::for_service(app.worker_fence.clone());
        let central = app.central.as_ref().expect("configured Central");
        capture_review(&central.source, source_only, &cancellation)
    })
    .await;
    let input = match captured {
        Ok(Ok(input)) => input,
        Ok(Err(response)) => return response,
        Err(error) => {
            eprintln!("capture local review: {error}");
            return error_response(500, "Could not capture the project review.");
        }
    };
    if let Err(response) = central.import_issue(&issue, &local).await {
        return response;
    }
    let mut payload = json!({"id":id,"project":central.project,"issueId":issue,"prompt":prompt,
        "revision":input.revision,"criteria":criteria});
    if let Some(patch) = input.patch {
        payload["patch"] = json!(patch);
    }
    if let Some(snapshot) = input.snapshot {
        match central.upload_snapshot(snapshot).await {
            Ok(sha256) => payload["sourceSnapshotSha256"] = json!(sha256),
            Err(response) => return response,
        }
    }
    match central.request("/v1/reviews", Some(payload)).await {
        Ok((status, result)) => json_response(status.as_u16(), result),
        Err(response) => response,
    }
}

struct ReviewInput {
    revision: String,
    patch: Option<String>,
    snapshot: Option<String>,
}

fn capture_review(
    source: &ReviewSource,
    source_only: bool,
    cancellation: &Cancellation,
) -> Result<ReviewInput, Response> {
    if matches!(source, ReviewSource::Unavailable) {
        return Err(error_response(
            503,
            "Configure the project service's review snapshot executable before submitting a review.",
        ));
    }
    if source_only && !matches!(source, ReviewSource::Snapshot(_)) {
        return Err(error_response(
            503,
            "Source-only reviews require the project service's review snapshot executable.",
        ));
    }
    let (root, revision, patch) = if source_only {
        let (root, revision) = project::committed_checkout().map_err(|error| {
            eprintln!("capture local review revision: {error}");
            error_response(
                409,
                "The project requires a baseline Git commit before starting a source-only review.",
            )
        })?;
        (root, revision, None)
    } else {
        let project::Capture {
            root,
            revision,
            patch,
        } = project::capture().map_err(|error| {
            eprintln!("capture local review patch: {error}");
            error_response(
                409,
                "Could not capture a Git patch from the configured project.",
            )
        })?;
        (root, revision, Some(patch))
    };
    let revision = revision.strip_prefix("commit:").unwrap_or(&revision);
    if !remote_review::is_full_revision(revision) {
        return Err(error_response(
            409,
            "The project requires a baseline Git commit before starting a Central review.",
        ));
    }
    let snapshot = if let ReviewSource::Snapshot(executable) = source {
        let snapshot = remote_review::export_workspace(executable, &root, revision, cancellation)
            .map_err(|error| {
            if error.is::<OutputLimitExceeded>() {
                return error_response(413, "The project review snapshot exceeds 32 MiB.");
            }
            if error.is::<remote_review::RevisionUnavailable>() {
                return error_response(409, "The project review baseline is unavailable.");
            }
            eprintln!("export local review baseline: {error}");
            error_response(500, "Could not export the project review baseline.")
        })?;
        Some(snapshot)
    } else {
        None
    };
    Ok(ReviewInput {
        revision: revision.to_owned(),
        patch,
        snapshot,
    })
}

fn review_criteria(body: &Value) -> Option<Vec<&str>> {
    let Some(criteria) = body.get("criteria") else {
        return Some(Vec::new());
    };
    let criteria = criteria.as_array()?;
    if criteria.len() > 8 {
        return None;
    }
    let mut normalized = Vec::with_capacity(criteria.len());
    for criterion in criteria {
        let criterion = criterion.as_str()?.trim();
        if criterion.is_empty() || criterion.len() > 512 || normalized.contains(&criterion) {
            return None;
        }
        normalized.push(criterion);
    }
    Some(normalized)
}

fn same_review_criteria(review: &Value, criteria: &[&str]) -> bool {
    review
        .get("criteria")
        .map_or(criteria.is_empty(), |authored| *authored == json!(criteria))
}

async fn load(web: &Arc<Web>, issue: &str, id: &str) -> Result<Value, Response> {
    load_issue(web, issue).await?;
    if !valid_id(id) {
        return Err(error_response(404, "Review not found."));
    }
    let central = web
        .app
        .central
        .as_ref()
        .ok_or_else(|| error_response(404, "Central reviews are unavailable."))?;
    let (_, result) = central.request(&format!("/v1/reviews/{id}"), None).await?;
    if !belongs(central, &result, issue) {
        return Err(error_response(404, "Review not found."));
    }
    Ok(result)
}

fn belongs(central: &Central, review: &Value, issue: &str) -> bool {
    review["project"] == central.project && review["issueId"] == issue
}

pub(super) async fn detail(
    State(web): State<Arc<Web>>,
    Path((issue, id)): Path<(String, String)>,
) -> Response {
    match load(&web, &issue, &id).await {
        Ok(review) => json_response(200, review),
        Err(response) => response,
    }
}

pub(super) async fn transcript(
    State(web): State<Arc<Web>>,
    Path((issue, id, stage, generation)): Path<(String, String, String, i32)>,
) -> Response {
    if generation < 1
        || matches!(stage.as_str(), "" | "." | "..")
        || stage.len() > 128
        || !stage
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return error_response(404, "Review conversation not found.");
    }
    if let Err(response) = load(&web, &issue, &id).await {
        return response;
    }
    let central = web.app.central.as_ref().expect("configured Central");
    let path = format!("/v1/reviews/{id}/transcripts/{stage}/{generation}");
    match central.request(&path, None).await {
        Ok((status, transcript)) => json_response(status.as_u16(), transcript),
        Err(response) if response.status() == StatusCode::NOT_FOUND => {
            error_response(404, "Review conversation not found.")
        }
        Err(response) => response,
    }
}

pub(super) async fn cancel(
    State(web): State<Arc<Web>>,
    Path((issue, id)): Path<(String, String)>,
) -> Response {
    if let Err(response) = load(&web, &issue, &id).await {
        return response;
    }
    let central = web.app.central.as_ref().expect("configured Central");
    match central
        .request(&format!("/v1/reviews/{id}/cancel"), Some(json!({})))
        .await
    {
        Ok((status, _)) => json_response(status.as_u16(), json!({"id":id})),
        Err(response) => response,
    }
}

pub(super) async fn answer(
    State(web): State<Arc<Web>>,
    Path((issue, id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    if let Err(response) = load(&web, &issue, &id).await {
        return response;
    }
    let (Some(question_id), Some(answer)) = (body["questionId"].as_str(), body["answer"].as_str())
    else {
        return error_response(400, "A review question ID and answer are required.");
    };
    let central = web.app.central.as_ref().expect("configured Central");
    let path = format!("/v1/tasks/{id}/answer");
    let payload = json!({"questionId": question_id, "answer": answer});
    match central.request(&path, Some(payload)).await {
        Ok((status, review)) if review["id"] == id && belongs(central, &review, &issue) => {
            json_response(status.as_u16(), review)
        }
        Ok(_) => error_response(502, "Central returned an invalid review response."),
        Err(response) => response,
    }
}

#[cfg(test)]
mod tests {
    use super::{review_criteria, same_review_criteria};
    use serde_json::json;

    #[test]
    fn review_criteria_normalize_without_reordering_and_compare_only_authored_criteria() {
        let draft = json!({"criteria": ["  Preserve saved settings  ", "Reject invalid input"]});
        let criteria = review_criteria(&draft).unwrap();
        assert_eq!(
            criteria,
            ["Preserve saved settings", "Reject invalid input"]
        );
        assert!(same_review_criteria(
            &json!({"criteria": criteria}),
            &criteria
        ));
        assert!(!same_review_criteria(
            &json!({"criteria": [criteria[1], criteria[0]]}),
            &criteria
        ));
        assert!(!same_review_criteria(&json!({}), &criteria));
        assert_eq!(review_criteria(&json!({})), Some(Vec::new()));
        assert!(same_review_criteria(
            &json!({"criterionResults": [{"criterion": "Planner proposal"}]}),
            &[]
        ));
    }

    #[test]
    fn review_criteria_reject_duplicates_invalid_shapes_and_oversized_utf8() {
        for body in [
            json!({"criteria": ["same", " same "]}),
            json!({"criteria": ["  "]}),
            json!({"criteria": [42]}),
            json!({"criteria": "plain"}),
            json!({"criteria": null}),
            json!({"criteria": ["é".repeat(257)]}),
            json!({"criteria": (0..9).map(|n| n.to_string()).collect::<Vec<_>>()}),
        ] {
            assert_eq!(review_criteria(&body), None, "{body}");
        }
        let largest = json!({"criteria": ["é".repeat(256)]});
        assert_eq!(review_criteria(&largest).unwrap()[0].len(), 512);
    }
}
