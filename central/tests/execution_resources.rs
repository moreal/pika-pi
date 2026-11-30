use std::{env, time::Duration};

use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use pika_pi_central::Central;
use serde_json::{Value, json};
use tower::ServiceExt;

const ADMIN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const EXECUTOR: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const FOREIGN_EXECUTOR: &str = "9999999999999999999999999999999999999999999999999999999999999999";
const ENROLLMENT: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const DEVICE: &str = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const FOREIGN_ENROLLMENT: &str = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
const FOREIGN_DEVICE: &str = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const PROJECT: &str = "resources-project";
const FOREIGN_PROJECT: &str = "foreign-resources-project";
const DEVICE_ID: &str = "resources-device";
const FOREIGN_DEVICE_ID: &str = "foreign-resources-device";
const EXECUTOR_ID: &str = "resource-executor";
const INSTANCE: &str = "1234567890abcdef1234567890abcdef";

struct Reply {
    status: StatusCode,
    body: Value,
}

impl Reply {
    fn expect(self, status: StatusCode) -> Value {
        assert_eq!(self.status, status, "{}", self.body);
        self.body
    }
}

async fn request(app: &Router, method: &str, path: &str, token: &str, body: Value) -> Reply {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let body = serde_json::from_slice(&body)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&body).into_owned()));
    Reply { status, body }
}

fn resources(cpu: u32, memory_mib: u64, processes: u32) -> Value {
    json!({"cpuPercent":cpu,"memoryBytes":memory_mib * 1024 * 1024,"maxProcesses":processes})
}

async fn open(url: &str) -> Central {
    let executors = json!({
        PROJECT:{"executorId":EXECUTOR_ID,"token":EXECUTOR},
        FOREIGN_PROJECT:{"executorId":EXECUTOR_ID,"token":FOREIGN_EXECUTOR},
    });
    let policy = json!({
        "limit":resources(100, 1000, 100),
        "deviceProfiles":{
            DEVICE_ID:{
                "exclusive":resources(70,700,70),
                "fits":resources(40,400,40),
                "cpu-heavy":resources(41,400,40),
                "memory-heavy":resources(40,401,40),
                "process-heavy":resources(40,400,41),
                "restricted":resources(1,1,1),
            },
            FOREIGN_DEVICE_ID:{"exclusive":resources(70,700,70)}
        },
        "projectExecutors":{
            PROJECT:{EXECUTOR_ID:resources(60,600,60)},
            FOREIGN_PROJECT:{EXECUTOR_ID:resources(60,600,60)},
        },
    });
    Central::connect(url, ADMIN, Duration::from_secs(120))
        .await
        .unwrap()
        .with_implementation_executors(&executors.to_string())
        .unwrap()
        .with_execution_resource_policy(&policy.to_string())
        .unwrap()
}

async fn register_device(
    app: &Router,
    device: &str,
    project: &str,
    profiles: &[&str],
    enrollment: &str,
    credential: &str,
) {
    request(
        app,
        "PUT",
        &format!("/v1/admin/devices/{device}"),
        ADMIN,
        json!({"enrollment_token":enrollment,"projects":[project],"profiles":profiles,"capacity":8}),
    )
    .await
    .expect(StatusCode::CREATED);
    request(
        app,
        "POST",
        &format!("/v1/devices/{device}/enroll"),
        enrollment,
        json!({"credential":credential}),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
}

async fn submit_job(app: &Router, project: &str, profile: &str, id: &str) {
    request(
        app,
        "POST",
        "/v1/jobs",
        ADMIN,
        json!({"id":id,"project":project,"profile":profile,"input":{},"max_attempts":1}),
    )
    .await
    .expect(StatusCode::CREATED);
}

async fn submit_task(app: &Router, project: &str, request_id: &str) -> String {
    request(
        app,
        "POST",
        "/v1/tasks",
        ADMIN,
        json!({"project":project,"requestId":request_id,"outcome":"Change the project fixture."}),
    )
    .await
    .expect(StatusCode::ACCEPTED)["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn poll(app: &Router, project: &str, token: &str) -> Reply {
    request(
        app,
        "POST",
        &format!("/v1/project-executor/{project}/poll"),
        token,
        json!({"executorId":EXECUTOR_ID,"localInstance":INSTANCE}),
    )
    .await
}

async fn claim(app: &Router, worker: &str, profiles: &[&str]) -> Reply {
    request(
        app,
        "POST",
        &format!("/v1/devices/{DEVICE_ID}/claim"),
        DEVICE,
        json!({"worker":worker,"profiles":profiles,"capacity":8}),
    )
    .await
}

async fn project_failed(app: &Router, project: &str, token: &str, id: &str) {
    request(
        app,
        "POST",
        &format!("/v1/project-executor/{project}/{id}/sync"),
        token,
        json!({"executorId":EXECUTOR_ID,"localInstance":INSTANCE,"after":0,
            "events":[{"cursor":1,"phase":"failed","state":"failed"}],
            "observation":{"phase":"failed","state":"failed"}}),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
}

async fn device_succeeded(app: &Router, lease: &Value) {
    request(
        app,
        "POST",
        &format!("/v1/devices/{DEVICE_ID}/complete"),
        DEVICE,
        json!({"key":lease["key"],"result":{"state":"succeeded","output":{}}}),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn replicas_share_resource_admission_and_hold_expired_devices_until_cleanup() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = open(&url).await;
    let primary = service.router();
    let replica = open(&url).await.router();
    for project in [PROJECT, FOREIGN_PROJECT] {
        request(
            &primary,
            "PUT",
            &format!("/v1/projects/{project}"),
            ADMIN,
            json!({"name":project}),
        )
        .await
        .expect(StatusCode::CREATED);
    }
    register_device(
        &primary,
        DEVICE_ID,
        PROJECT,
        &[
            "exclusive",
            "fits",
            "cpu-heavy",
            "memory-heavy",
            "process-heavy",
            "unconfigured",
        ],
        ENROLLMENT,
        DEVICE,
    )
    .await;
    register_device(
        &primary,
        FOREIGN_DEVICE_ID,
        FOREIGN_PROJECT,
        &["exclusive"],
        FOREIGN_ENROLLMENT,
        FOREIGN_DEVICE,
    )
    .await;

    let raced_id = submit_task(&primary, PROJECT, "resource-race-project").await;
    let foreign_task = submit_task(&primary, FOREIGN_PROJECT, "resource-foreign-project").await;
    submit_job(&primary, PROJECT, "exclusive", "resource-race-device").await;
    submit_job(
        &primary,
        FOREIGN_PROJECT,
        "exclusive",
        "resource-foreign-device",
    )
    .await;
    submit_job(
        &primary,
        PROJECT,
        "restricted",
        "resource-restricted-profile",
    )
    .await;
    submit_job(
        &primary,
        PROJECT,
        "unconfigured",
        "resource-unconfigured-profile",
    )
    .await;
    let (assignment, lease) = tokio::join!(
        poll(&primary, PROJECT, EXECUTOR),
        claim(&replica, "exclusive-worker", &["exclusive"])
    );
    let assignment = assignment.expect(StatusCode::OK);
    let project_won = assignment["tasks"].as_array().unwrap().len() == 1;
    assert_ne!(project_won, lease.status == StatusCode::OK);
    let (pending_id, lease) = if project_won {
        assert_eq!(assignment["tasks"][0]["id"], raced_id);
        lease.expect(StatusCode::NO_CONTENT);
        project_failed(&replica, PROJECT, EXECUTOR, &raced_id).await;
        let lease = claim(&primary, "exclusive-worker", &["exclusive"])
            .await
            .expect(StatusCode::OK);
        let pending = submit_task(&primary, PROJECT, "resource-after-race").await;
        (pending, lease)
    } else {
        assert_eq!(assignment["tasks"], json!([]));
        (raced_id, lease.expect(StatusCode::OK))
    };
    assert_eq!(lease["job"]["id"], "resource-race-device");
    let poll_before_cleanup = poll(&primary, PROJECT, EXECUTOR)
        .await
        .expect(StatusCode::OK);
    assert_eq!(poll_before_cleanup["tasks"], json!([]));
    assert!(matches!(
        poll(&replica, FOREIGN_PROJECT, EXECUTOR).await.status,
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN,
    ));
    let cleanup = format!("/v1/devices/{DEVICE_ID}/cleanup");
    let key = lease["key"].clone();
    request(&primary, "POST", &cleanup, DEVICE, key.clone())
        .await
        .expect(StatusCode::CONFLICT);

    let database = sqlx::PgPool::connect(&url).await.unwrap();
    let expired = sqlx::query(
        "UPDATE pika_queue_attempts SET expires_at = clock_timestamp() WHERE job_id = $1",
    )
    .bind("resource-race-device")
    .execute(&database)
    .await
    .unwrap();
    assert_eq!(expired.rows_affected(), 1);
    assert_eq!(service.reap_expired().await.unwrap(), 1);
    let expired = request(
        &primary,
        "GET",
        "/v1/jobs/resource-race-device",
        ADMIN,
        Value::Null,
    )
    .await
    .expect(StatusCode::OK);
    assert_eq!(expired["attempts"][0]["state"], "expired");
    let replica = open(&url).await.router();
    assert_eq!(
        poll(&replica, PROJECT, EXECUTOR)
            .await
            .expect(StatusCode::OK)["tasks"],
        json!([])
    );
    let mut wrong_key = key.clone();
    wrong_key["worker"] = json!("another-worker");
    request(&primary, "POST", &cleanup, DEVICE, wrong_key)
        .await
        .expect(StatusCode::GONE);
    request(
        &replica,
        "POST",
        &format!("/v1/devices/{FOREIGN_DEVICE_ID}/cleanup"),
        FOREIGN_DEVICE,
        key.clone(),
    )
    .await
    .expect(StatusCode::GONE);
    assert_eq!(
        poll(&primary, PROJECT, EXECUTOR)
            .await
            .expect(StatusCode::OK)["tasks"],
        json!([])
    );
    request(&replica, "POST", &cleanup, DEVICE, key.clone())
        .await
        .expect(StatusCode::NO_CONTENT);
    request(&primary, "POST", &cleanup, DEVICE, key)
        .await
        .expect(StatusCode::NO_CONTENT);
    let granted = poll(&replica, PROJECT, EXECUTOR)
        .await
        .expect(StatusCode::OK);
    assert_eq!(granted["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(granted["tasks"][0]["id"], pending_id);

    for profile in ["cpu-heavy", "memory-heavy", "process-heavy"] {
        submit_job(&primary, PROJECT, profile, &format!("resource-{profile}")).await;
        claim(&replica, "weighted-worker", &[profile])
            .await
            .expect(StatusCode::NO_CONTENT);
    }
    claim(
        &replica,
        "weighted-worker",
        &["restricted", "unconfigured", "exclusive"],
    )
    .await
    .expect(StatusCode::NO_CONTENT);
    submit_job(&primary, PROJECT, "fits", "resource-exact-fit").await;
    let fit = claim(&replica, "weighted-worker", &["cpu-heavy", "fits"])
        .await
        .expect(StatusCode::OK);
    assert_eq!(fit["job"]["id"], "resource-exact-fit");
    assert_eq!(
        poll(&replica, FOREIGN_PROJECT, FOREIGN_EXECUTOR)
            .await
            .expect(StatusCode::OK)["tasks"],
        json!([])
    );

    let alongside = submit_task(&primary, PROJECT, "resource-same-executor").await;
    let shared = poll(&replica, PROJECT, EXECUTOR)
        .await
        .expect(StatusCode::OK);
    let shared = shared["tasks"].as_array().unwrap();
    assert_eq!(shared.len(), 2);
    assert!(shared.iter().any(|task| task["id"] == pending_id));
    assert!(shared.iter().any(|task| task["id"] == alongside));
    project_failed(&primary, PROJECT, EXECUTOR, &pending_id).await;
    claim(&replica, "another-worker", &["cpu-heavy"])
        .await
        .expect(StatusCode::NO_CONTENT);
    project_failed(&replica, PROJECT, EXECUTOR, &alongside).await;
    let released = claim(&replica, "another-worker", &["cpu-heavy"])
        .await
        .expect(StatusCode::OK);
    assert_eq!(released["job"]["id"], "resource-cpu-heavy");
    device_succeeded(&primary, &released).await;
    device_succeeded(&replica, &fit).await;
    let foreign = poll(&replica, FOREIGN_PROJECT, FOREIGN_EXECUTOR)
        .await
        .expect(StatusCode::OK);
    assert_eq!(foreign["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(foreign["tasks"][0]["id"], foreign_task);

    submit_job(&primary, PROJECT, "fits", "resource-revoked-device").await;
    let revoked = claim(&primary, "revoked-worker", &["fits"])
        .await
        .expect(StatusCode::OK);
    assert_eq!(revoked["job"]["id"], "resource-revoked-device");
    let key = revoked["key"].clone();
    let admin_cleanup = format!("/v1/admin/devices/{DEVICE_ID}/execution-cleanup");
    request(&primary, "POST", &admin_cleanup, ADMIN, key.clone())
        .await
        .expect(StatusCode::CONFLICT);
    request(
        &primary,
        "DELETE",
        &format!("/v1/admin/devices/{DEVICE_ID}"),
        ADMIN,
        Value::Null,
    )
    .await
    .expect(StatusCode::NO_CONTENT);
    project_failed(&replica, FOREIGN_PROJECT, FOREIGN_EXECUTOR, &foreign_task).await;
    request(&replica, "POST", &cleanup, DEVICE, key.clone())
        .await
        .expect(StatusCode::UNAUTHORIZED);
    request(
        &replica,
        "POST",
        &admin_cleanup,
        FOREIGN_DEVICE,
        key.clone(),
    )
    .await
    .expect(StatusCode::UNAUTHORIZED);
    request(
        &primary,
        "POST",
        &format!("/v1/admin/devices/{FOREIGN_DEVICE_ID}/execution-cleanup"),
        ADMIN,
        key.clone(),
    )
    .await
    .expect(StatusCode::GONE);
    let foreign_claim = format!("/v1/devices/{FOREIGN_DEVICE_ID}/claim");
    let foreign_worker = json!({"worker":"foreign-worker","profiles":["exclusive"],"capacity":8});
    request(
        &replica,
        "POST",
        &foreign_claim,
        FOREIGN_DEVICE,
        foreign_worker.clone(),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
    request(&replica, "POST", &admin_cleanup, ADMIN, key)
        .await
        .expect(StatusCode::NO_CONTENT);
    let shared_again = request(
        &primary,
        "POST",
        &foreign_claim,
        FOREIGN_DEVICE,
        foreign_worker,
    )
    .await
    .expect(StatusCode::OK);
    assert_eq!(shared_again["job"]["id"], "resource-foreign-device");
}
