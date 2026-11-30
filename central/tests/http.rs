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
const GRANT: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const DEVICE: &str = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const OTHER: &str = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
const REPLACEMENT: &str = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn issue_task_updates_signal_committed_changes_across_central_replicas() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let producer = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let replica = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let project = "/v1/projects/task-updates";
    call(
        &producer,
        "PUT",
        project,
        ADMIN,
        json!({"name":"Task updates"}),
        StatusCode::CREATED,
    )
    .await;
    for id in ["relevant", "other"] {
        call(
            &producer,
            "PUT",
            &format!("{project}/issues/{id}"),
            ADMIN,
            json!({"title":id,"description":"A test issue","criteria":""}),
            StatusCode::CREATED,
        )
        .await;
    }
    let subscribe = async |path: String, token| {
        replica
            .clone()
            .oneshot(
                Request::get(path)
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap()
    };
    let issue_stream = |issue| format!("{project}/issues/{issue}/task-updates");
    let inbox_stream = "/v1/workspace/task-updates";
    assert_eq!(
        subscribe(issue_stream("relevant"), OTHER).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        subscribe(inbox_stream.into(), OTHER).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        subscribe(issue_stream("missing"), ADMIN).await.status(),
        StatusCode::NOT_FOUND
    );
    let mut relevant = subscribe(issue_stream("relevant"), ADMIN).await;
    let mut other = subscribe(issue_stream("other"), ADMIN).await;
    let mut inbox = subscribe(inbox_stream.into(), ADMIN).await;
    for stream in [&mut relevant, &mut other, &mut inbox] {
        assert_eq!(stream.headers()["content-type"], "text/event-stream");
        assert_eq!(stream.headers()["x-accel-buffering"], "no");
        let data = stream
            .body_mut()
            .frame()
            .await
            .unwrap()
            .unwrap()
            .into_data()
            .unwrap();
        assert_eq!(data.as_ref(), b"data: refresh\n\n");
    }
    call(&producer, "POST", "/v1/reviews", ADMIN, json!({
        "id":"update-review","project":"task-updates","issueId":"relevant","revision":"a".repeat(40),
        "patch":"diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n","prompt":"Review the test issue",
    }), StatusCode::CREATED).await;
    async fn changed(body: &mut Body) {
        let data = tokio::time::timeout(Duration::from_secs(1), body.frame())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_data()
            .unwrap();
        assert_eq!(data.as_ref(), b"data: refresh\n\n");
    }
    changed(relevant.body_mut()).await;
    changed(inbox.body_mut()).await;
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    let mut transaction = pool.begin().await.unwrap();
    sqlx::query("UPDATE pika_review_workflows SET phase='completed' WHERE id='update-review'")
        .execute(&mut *transaction)
        .await
        .unwrap();
    for stream in [&mut relevant, &mut inbox] {
        assert!(
            tokio::time::timeout(Duration::from_millis(100), stream.body_mut().frame())
                .await
                .is_err()
        );
    }
    transaction.commit().await.unwrap();
    changed(relevant.body_mut()).await;
    changed(inbox.body_mut()).await;
    let question = json!({"id":"target","question":"Which setting?","reason":"Set the scope."});
    sqlx::query(
        "INSERT INTO pika_implementation_tasks(id,project,issue_id,executor_id,request,local_request,
            state,phase,trace_id,observation)
         VALUES ('implementation-update','task-updates','relevant','test','{\"outcome\":\"Set option\"}',
            '{}','waiting','waiting',repeat('a',32),$1)",
    )
    .bind(sqlx::types::Json(json!({"question":question})))
    .execute(&pool)
    .await
    .unwrap();
    changed(relevant.body_mut()).await;
    changed(inbox.body_mut()).await;
    sqlx::query(
        "INSERT INTO pika_implementation_task_questions(task_id,question_id,question,reason)
         VALUES ('implementation-update','target','Which setting?','Set the scope.')",
    )
    .execute(&pool)
    .await
    .unwrap();
    changed(relevant.body_mut()).await;
    changed(inbox.body_mut()).await;
    let answered = call(
        &producer, "POST", "/v1/tasks/implementation-update/answer", ADMIN,
        json!({"questionId":"target","answer":"Use the existing option."}), StatusCode::ACCEPTED,
    ).await;
    assert_eq!(answered["phase"], "waiting");
    assert_eq!(answered["answerPending"], true);
    changed(relevant.body_mut()).await;
    changed(inbox.body_mut()).await;
    assert!(
        tokio::time::timeout(Duration::from_millis(100), other.body_mut().frame())
            .await
            .is_err()
    );
}

fn review_brief(slot: &str, scope: &str) -> Value {
    json!({
        "slot": slot,
        "scope": scope,
        "evidence": format!("Return the {slot} evidence."),
        "verification": format!("Check the {slot} evidence against the patch."),
    })
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn model_checkpoints_are_immutable_and_follow_only_a_live_replacement_lease() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let database = sqlx::PgPool::connect(&url).await.unwrap();
    let project = "checkpoint-project";
    let original = "checkpoint-original";
    let replacement = "checkpoint-replacement";
    let original_credential = "d7".repeat(32);
    let replacement_credential = "d8".repeat(32);
    for (device_id, enrollment, credential) in [
        (original, "d5".repeat(32), &original_credential),
        (replacement, "d6".repeat(32), &replacement_credential),
    ] {
        call(
            &app,
            "PUT",
            &format!("/v1/admin/devices/{device_id}"),
            ADMIN,
            json!({"enrollment_token":enrollment,"projects":[project],"profiles":["orchestrator"],"capacity":2}),
            StatusCode::CREATED,
        )
        .await;
        call(
            &app,
            "POST",
            &format!("/v1/devices/{device_id}/enroll"),
            &enrollment,
            json!({"credential":credential}),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    call(
        &app,
        "PUT",
        &format!("/v1/projects/{project}"),
        ADMIN,
        json!({"name":"Checkpoint project"}),
        StatusCode::CREATED,
    )
    .await;
    let units = json!({"input":1,"output":1,"cacheRead":0,"cacheWrite":0});
    call(
        &app,
        "PUT",
        "/v1/admin/model-rates",
        ADMIN,
        json!({"provider":"checkpoint","model":"model","version":"v1","nanoUsdPerToken":units}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let review = |id: &str| json!({"id":id,"project":project,"revision":"a".repeat(40),"patch":"diff --git a/a b/a\nnew file mode 100644\nindex 0000000..e69de29\n","prompt":"Review."});
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        review("checkpoint-one"),
        StatusCode::CREATED,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let worker = json!({"worker":"one","profiles":["orchestrator"],"capacity":2});
    let original_claim = format!("/v1/devices/{original}/claim");
    let key = call(
        &app,
        "POST",
        &original_claim,
        &original_credential,
        worker.clone(),
        StatusCode::OK,
    )
    .await["key"]
        .clone();
    let digest = "a".repeat(64);
    let endpoint = format!("/v1/devices/{original}/model-checkpoints/{digest}");
    let first_body = "ZGF0YTogW0RPTkVdCgo=";
    let submission = json!({"key":key,"modelRequestId":"settled","bodyBase64":first_body});
    call(
        &app,
        "POST",
        &endpoint,
        &original_credential,
        key.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "POST",
        &endpoint,
        &replacement_credential,
        key.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let mut wrong_worker = key.clone();
    wrong_worker["worker"] = json!("another");
    call(
        &app,
        "POST",
        &endpoint,
        &original_credential,
        wrong_worker,
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "PUT",
        &endpoint,
        &original_credential,
        submission.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    let metering = format!("/v1/devices/{original}/projects/{project}/model-requests/settled");
    call(
        &app,
        "PUT",
        &format!("{metering}/reservation"),
        &original_credential,
        json!({"key":key,"provider":"checkpoint","model":"model","version":"v1","estimate":units}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{metering}/settlement"),
        &original_credential,
        json!({"key":key,"usage":null}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &endpoint,
        &original_credential,
        submission.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{metering}/settlement"),
        &original_credential,
        json!({"key":key,"usage":units}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let mut malformed = submission.clone();
    malformed["bodyBase64"] = json!("YQ");
    call(
        &app,
        "PUT",
        &endpoint,
        &original_credential,
        malformed,
        StatusCode::BAD_REQUEST,
    )
    .await;
    for _ in 0..2 {
        call(
            &app,
            "PUT",
            &endpoint,
            &original_credential,
            submission.clone(),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    let mut differing = submission.clone();
    differing["bodyBase64"] = json!("YQ==");
    call(
        &app,
        "PUT",
        &endpoint,
        &original_credential,
        differing,
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!(
            "/v1/devices/{original}/model-checkpoints/{}",
            "b".repeat(64)
        ),
        &original_credential,
        submission.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "POST",
        &endpoint,
        &original_credential,
        key.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;

    let job = key["job"].as_str().unwrap();
    sqlx::query("UPDATE pika_queue_attempts SET expires_at = clock_timestamp() WHERE job_id = $1")
        .bind(job)
        .execute(&database)
        .await
        .unwrap();
    call(
        &app,
        "POST",
        &endpoint,
        &original_credential,
        key.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "PUT",
        &endpoint,
        &original_credential,
        submission,
        StatusCode::CONFLICT,
    )
    .await;
    service.reap_expired().await.unwrap();
    drop(app);
    drop(service);

    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let next = call(
        &app,
        "POST",
        &format!("/v1/devices/{replacement}/claim"),
        &replacement_credential,
        worker.clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(next["key"]["job"], job);
    assert_eq!(next["key"]["generation"], 2);
    let replacement_endpoint = format!("/v1/devices/{replacement}/model-checkpoints/{digest}");
    let checkpoint = call(
        &app,
        "POST",
        &replacement_endpoint,
        &replacement_credential,
        next["key"].clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(checkpoint, json!({"bodyBase64":first_body,"generation":1}));
    call(
        &app,
        "PUT",
        &replacement_endpoint,
        &replacement_credential,
        json!({"key":next["key"],"modelRequestId":"settled","bodyBase64":first_body}),
        StatusCode::NOT_FOUND,
    )
    .await;
    for (projects, profiles) in [
        (vec![project], vec!["tests"]),
        (vec!["other-project"], vec!["orchestrator"]),
    ] {
        sqlx::query("UPDATE pika_device_registry SET projects = $2, profiles = $3 WHERE id = $1")
            .bind(replacement)
            .bind(projects)
            .bind(profiles)
            .execute(&database)
            .await
            .unwrap();
        call(
            &app,
            "POST",
            &replacement_endpoint,
            &replacement_credential,
            next["key"].clone(),
            StatusCode::UNAUTHORIZED,
        )
        .await;
    }
    sqlx::query("UPDATE pika_device_registry SET projects = ARRAY[$2], profiles = ARRAY['orchestrator'] WHERE id = $1")
        .bind(replacement)
        .bind(project)
        .execute(&database)
        .await
        .unwrap();
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        review("checkpoint-two"),
        StatusCode::CREATED,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let other = call(
        &app,
        "POST",
        &original_claim,
        &original_credential,
        worker.clone(),
        StatusCode::OK,
    )
    .await;
    assert_ne!(other["key"]["job"], job);
    call(
        &app,
        "POST",
        &endpoint,
        &original_credential,
        other["key"].clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/jobs",
        ADMIN,
        json!({"id":"checkpoint-direct","project":project,"profile":"orchestrator","input":{},"max_attempts":1}),
        StatusCode::CREATED,
    )
    .await;
    let direct = call(
        &app,
        "POST",
        &original_claim,
        &original_credential,
        json!({"worker":"two","profiles":["orchestrator"],"capacity":2}),
        StatusCode::OK,
    )
    .await;
    assert_eq!(direct["key"]["job"], "checkpoint-direct");
    call(
        &app,
        "POST",
        &endpoint,
        &original_credential,
        direct["key"].clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;

    sqlx::query(
        "UPDATE pika_model_checkpoints SET expires_at = clock_timestamp() WHERE job_id = $1",
    )
    .bind(job)
    .execute(&database)
    .await
    .unwrap();
    call(
        &app,
        "POST",
        &replacement_endpoint,
        &replacement_credential,
        next["key"].clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    service.prune_model_checkpoints().await.unwrap();
    let remaining: i64 =
        sqlx::query_scalar("SELECT count(*) FROM pika_model_checkpoints WHERE job_id = $1")
            .bind(job)
            .fetch_one(&database)
            .await
            .unwrap();
    assert_eq!(remaining, 0);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn budget_holds_review_until_a_reservation_settles() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let project = "/v1/projects/hold-review";
    let claim = "/v1/devices/hold-device/claim";
    let complete = "/v1/devices/hold-device/complete";
    let review = "/v1/reviews/budget-held";
    let grant = "12".repeat(32);
    let device = "34".repeat(32);
    let rate = json!({"provider":"hold","model":"model","version":"v1",
        "nanoUsdPerToken":{"input":10,"output":20,"cacheRead":0,"cacheWrite":0}});
    let estimate = |input, output| {
        json!({"provider":"hold","model":"model","version":"v1",
        "estimate":{"input":input,"output":output,"cacheRead":0,"cacheWrite":0}})
    };
    let worker = json!({"worker":"one","profiles":["orchestrator"],"capacity":1});

    call(
        &app,
        "PUT",
        project,
        ADMIN,
        json!({"name":"Budget hold"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{project}/budget"),
        ADMIN,
        json!({"limitNanoUsd":100}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/admin/model-rates",
        ADMIN,
        rate,
        StatusCode::NO_CONTENT,
    )
    .await;
    let mut competing = estimate(4, 0);
    competing["run"] = json!("existing");
    let existing = format!("{project}/model-requests/existing");
    call(
        &app,
        "PUT",
        &format!("{existing}/reservation"),
        ADMIN,
        competing,
        StatusCode::NO_CONTENT,
    )
    .await;

    call(&app, "PUT", "/v1/admin/devices/hold-device", ADMIN,
        json!({"enrollment_token":grant,"projects":["hold-review"],"profiles":["orchestrator"],"capacity":1}), StatusCode::CREATED).await;
    call(
        &app,
        "POST",
        "/v1/devices/hold-device/enroll",
        &grant,
        json!({"credential":device}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(&app, "POST", "/v1/reviews", ADMIN,
        json!({"id":"budget-held","project":"hold-review","revision":"a".repeat(40),"patch":"diff --git a/a b/a\nnew file mode 100644\nindex 0000000..e69de29\n","prompt":"Review."}), StatusCode::CREATED).await;
    service.advance_reviews().await.unwrap();
    let plan = call(&app, "POST", claim, &device, worker.clone(), StatusCode::OK).await;
    let mut request = estimate(3, 2);
    request["key"] = plan["key"].clone();
    let reservation =
        "/v1/devices/hold-device/projects/hold-review/model-requests/plan/reservation";
    let denial = call(
        &app,
        "PUT",
        reservation,
        &device,
        request.clone(),
        StatusCode::PAYMENT_REQUIRED,
    )
    .await;
    assert_eq!(denial["requiredNanoUsd"], "70");
    let held = json!({"key":plan["key"],"result":{"state":"blocked","output":{
        "reason":"model_budget_exceeded","requiredNanoUsd":denial["requiredNanoUsd"]}}});
    call(
        &app,
        "POST",
        complete,
        &device,
        held.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    drop(app);
    drop(service);

    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    service.advance_reviews().await.unwrap();
    let status = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(status["phase"], "planning");
    assert_eq!(status["stages"]["plan"]["state"], "blocked");
    assert_eq!(
        status["stages"]["plan"]["attempts"][0]["output"]["reason"],
        "model_budget_exceeded"
    );
    call(
        &app,
        "POST",
        claim,
        &device,
        worker.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{existing}/settlement"),
        ADMIN,
        json!({"usage":{"input":1,"output":0,"cacheRead":0,"cacheWrite":0}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    call(
        &app,
        "POST",
        complete,
        &device,
        held,
        StatusCode::NO_CONTENT,
    )
    .await;
    let resumed = call(&app, "POST", claim, &device, worker, StatusCode::OK).await;
    assert_eq!(resumed["job"]["id"], plan["job"]["id"]);
    assert_eq!(resumed["key"]["generation"], 2);
    call(
        &app,
        "PUT",
        reservation,
        &device,
        request.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    request["key"] = resumed["key"].clone();
    call(
        &app,
        "PUT",
        reservation,
        &device,
        request,
        StatusCode::NO_CONTENT,
    )
    .await;
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn device_billing_is_fenced_by_the_leased_attempt() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let database = sqlx::PgPool::connect(&url).await.unwrap();
    let app = service.router();
    let project = "device-billing";
    let observation = |id: &str| {
        sqlx::query_scalar::<_, Option<sqlx::types::Json<Value>>>(
            "SELECT trace_observation FROM pika_model_requests WHERE project = $1 AND id = $2",
        )
        .bind(project)
        .bind(id.to_owned())
        .fetch_one(&database)
    };
    let timing = || {
        let millis = std::time::UNIX_EPOCH.elapsed().unwrap().as_millis() as f64;
        json!({"startedAtMs":millis + 0.5,"durationMs":1.25,
               "outcome":"succeeded","firstOutputMs":0.5})
    };
    call(
        &app,
        "PUT",
        "/v1/projects/device-billing",
        ADMIN,
        json!({"name":"Device billing"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/projects/foreign-billing",
        ADMIN,
        json!({"name":"Foreign billing"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/admin/model-rates",
        ADMIN,
        json!({"provider":"metered","model":"test","version":"v1",
        "nanoUsdPerToken":{"input":10,"output":20,"cacheRead":2,"cacheWrite":4}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let enrollment = "abababababababababababababababababababababababababababababababab";
    let credential = "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd";
    call(&app, "PUT", "/v1/admin/devices/metered-device", ADMIN,
        json!({"enrollment_token":enrollment,"projects":[project,"foreign-billing"],"profiles":["metered","orchestrator"],"capacity":1}),
        StatusCode::CREATED).await;
    call(
        &app,
        "POST",
        "/v1/devices/metered-device/enroll",
        enrollment,
        json!({"credential":credential}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/jobs",
        ADMIN,
        json!({"id":"metered-job","project":project,"profile":"metered",
        "input":{}, "max_attempts":1}),
        StatusCode::CREATED,
    )
    .await;
    let lease = call(
        &app,
        "POST",
        "/v1/devices/metered-device/claim",
        credential,
        json!({"worker":"one","profiles":["metered"],"capacity":1}),
        StatusCode::OK,
    )
    .await;
    let key = &lease["key"];
    let mut request = json!({"key":key,"provider":"metered","model":"test","version":"v1",
        "estimate":{"input":3,"output":2,"cacheRead":0,"cacheWrite":0}});
    let path = "/v1/devices/metered-device/projects/device-billing/model-requests/model-1";
    let reserve = format!("{path}/reservation");
    let settle = format!("{path}/settlement");
    call(
        &app,
        "PUT",
        &reserve,
        ADMIN,
        request.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "PUT",
        &reserve,
        OTHER,
        request.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "PUT",
        &reserve.replace("device-billing", "foreign-billing"),
        credential,
        request.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    request["key"]["worker"] = json!("someone-else");
    call(
        &app,
        "PUT",
        &reserve,
        credential,
        request.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    request["key"] = key.clone();
    request["run"] = json!("other-run");
    call(
        &app,
        "PUT",
        &reserve,
        credential,
        request.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    request.as_object_mut().unwrap().remove("run");
    call(
        &app,
        "PUT",
        &reserve,
        credential,
        request.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &reserve,
        credential,
        request.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/devices/metered-device/complete",
        credential,
        json!({"key":key,"result":{"state":"succeeded","output":{}}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &reserve.replace("model-1", "model-2"),
        credential,
        request,
        StatusCode::CONFLICT,
    )
    .await;
    let telemetry = timing();
    let usage = json!({"key":key,"usage":{"input":0,"output":1,"cacheRead":2,"cacheWrite":1},
                       "telemetry":telemetry});
    let mut wrong = usage.clone();
    wrong["key"]["generation"] = json!(2);
    call(
        &app,
        "PUT",
        &settle,
        credential,
        wrong,
        StatusCode::NOT_FOUND,
    )
    .await;
    assert!(observation("model-1").await.unwrap().is_none());
    let mut unsupported = usage.clone();
    unsupported["telemetry"]["arbitrary"] = json!("ignored");
    call(
        &app,
        "PUT",
        &settle,
        credential,
        unsupported,
        StatusCode::NO_CONTENT,
    )
    .await;
    assert!(observation("model-1").await.unwrap().is_none());
    call(
        &app,
        "PUT",
        &settle,
        credential,
        usage.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let mut replay = usage;
    replay["telemetry"]["durationMs"] = json!(2.5);
    call(
        &app,
        "PUT",
        &settle,
        credential,
        replay,
        StatusCode::NO_CONTENT,
    )
    .await;
    assert_eq!(observation("model-1").await.unwrap().unwrap().0, telemetry);
    let summary = call(
        &app,
        "GET",
        "/v1/projects/device-billing/budget?run=metered-job",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(summary["usage"]["reportedRequests"], 1);
    assert_eq!(summary["usage"]["estimatedCostNanoUsd"], "28");
    assert_eq!(summary["budget"]["reservedNanoUsd"], "0");
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        json!({
            "id":"billing-review", "project":project, "revision":"a".repeat(40),
            "patch":"diff --git a/a b/a\nnew file mode 100644\nindex 0000000..e69de29\n", "prompt":"Review save handling."
        }),
        StatusCode::CREATED,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let planner = call(
        &app,
        "POST",
        "/v1/devices/metered-device/claim",
        credential,
        json!({"worker":"one","profiles":["orchestrator"],"capacity":1}),
        StatusCode::OK,
    )
    .await;
    let review_reserve = reserve.replace("model-1", "review-model");
    let mut reservation = json!({"run":"other-review","key":planner["key"],"provider":"metered","model":"test","version":"v1",
        "estimate":{"input":3,"output":2,"cacheRead":0,"cacheWrite":0}});
    call(
        &app,
        "PUT",
        &review_reserve,
        credential,
        reservation.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    reservation.as_object_mut().unwrap().remove("run");
    call(
        &app,
        "PUT",
        &review_reserve,
        credential,
        reservation.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let review_settle = settle.replace("model-1", "review-model");
    let mut invalid = timing();
    invalid["firstOutputMs"] = json!(2.5);
    call(
        &app,
        "PUT",
        &review_settle,
        credential,
        json!({"key":planner["key"],"usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0},
               "telemetry":invalid}),
        StatusCode::NO_CONTENT,
    )
    .await;
    assert!(observation("review-model").await.unwrap().is_none());
    let summary = call(
        &app,
        "GET",
        "/v1/projects/device-billing/budget?run=billing-review",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(summary["usage"]["estimatedCostNanoUsd"], "30");
    let pending = review_reserve.replace("review-model", "review-pending");
    call(
        &app,
        "PUT",
        &pending,
        credential,
        reservation.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let late_usage = json!({"input":1,"output":0,"cacheRead":0,"cacheWrite":0});
    for state in ["expired", "cancelled"] {
        if state == "cancelled" {
            let replacement = call(
                &app,
                "POST",
                "/v1/devices/metered-device/claim",
                credential,
                json!({"worker":"one","profiles":["orchestrator"],"capacity":1}),
                StatusCode::OK,
            )
            .await;
            assert_eq!(replacement["key"]["job"], planner["key"]["job"]);
            assert_ne!(
                replacement["key"]["generation"],
                planner["key"]["generation"]
            );
            reservation["key"] = replacement["key"].clone();
        }
        let id = format!("review-{state}");
        let endpoint = format!("/v1/devices/metered-device/projects/{project}/model-requests/{id}");
        call(
            &app,
            "PUT",
            &format!("{endpoint}/reservation"),
            credential,
            reservation.clone(),
            StatusCode::NO_CONTENT,
        )
        .await;
        let mut telemetry = timing();
        telemetry["outcome"] = json!(if state == "expired" {
            "failed"
        } else {
            "cancelled"
        });
        if state == "expired" {
            sqlx::query(
                "UPDATE pika_queue_attempts SET expires_at = clock_timestamp() WHERE job_id = $1",
            )
            .bind(planner["key"]["job"].as_str().unwrap())
            .execute(&database)
            .await
            .unwrap();
            assert_eq!(service.reap_expired().await.unwrap(), 1);
        } else {
            call(
                &app,
                "POST",
                "/v1/reviews/billing-review/cancel",
                ADMIN,
                Value::Null,
                StatusCode::ACCEPTED,
            )
            .await;
            service.advance_reviews().await.unwrap();
        }
        let detail = call(
            &app,
            "GET",
            "/v1/reviews/billing-review",
            ADMIN,
            Value::Null,
            StatusCode::OK,
        )
        .await;
        assert_eq!(
            detail["stages"]["plan"]["attempts"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()["state"],
            state
        );
        call(
            &app,
            "PUT",
            &format!("{endpoint}/settlement"),
            credential,
            json!({"key":reservation["key"],"usage":late_usage,"telemetry":telemetry}),
            StatusCode::NO_CONTENT,
        )
        .await;
        assert_eq!(
            observation(id.as_str()).await.unwrap().unwrap().0,
            telemetry
        );
    }
    let summary = call(
        &app,
        "GET",
        "/v1/projects/device-billing/budget?run=billing-review",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(summary["usage"]["reportedRequests"], 3);
    assert_eq!(summary["usage"]["estimatedCostNanoUsd"], "50");
    call(
        &app,
        "DELETE",
        "/v1/admin/devices/metered-device",
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    let new_enrollment = "ae".repeat(32);
    let new_credential = "df".repeat(32);
    call(&app, "PUT", "/v1/admin/devices/metered-device", ADMIN,
        json!({"enrollment_token":new_enrollment,"projects":[project],"profiles":["orchestrator"],"capacity":1}),
        StatusCode::CREATED).await;
    call(
        &app,
        "POST",
        "/v1/devices/metered-device/enroll",
        &new_enrollment,
        json!({"credential":new_credential}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let settlement = review_settle.replace("review-model", "review-pending");
    let usage = late_usage;
    let report = json!({"key":planner["key"],"usage":usage,"telemetry":timing()});
    call(
        &app,
        "PUT",
        &settlement,
        credential,
        report.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    assert!(observation("review-pending").await.unwrap().is_none());
    call(
        &app,
        "PUT",
        &settlement,
        &new_credential,
        report,
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/projects/device-billing/model-requests/review-pending/settlement",
        ADMIN,
        json!({"usage":usage}),
        StatusCode::NO_CONTENT,
    )
    .await;
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn project_executor_model_ledger_requires_live_bound_task_and_allows_late_settlement() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let project = "executor-ledger";
    let foreign = "foreign-executor-ledger";
    let executor = "solver";
    let token = format!("pxe_{}", "42".repeat(32));
    let rotated_token = format!("pxe_{}", "45".repeat(32));
    let foreign_token = "43".repeat(32);
    let instance = "44".repeat(16);
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_implementation_executors(
            &json!({
                foreign: {"executorId":executor,"token":foreign_token},
            })
            .to_string(),
        )
        .unwrap();
    let app = service.router();
    for name in [project, foreign] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{name}"),
            ADMIN,
            json!({"name":name}),
            StatusCode::CREATED,
        )
        .await;
    }
    call(
        &app,
        "PUT",
        &format!("/v1/projects/{project}/executor/grant"),
        ADMIN,
        json!({"executorId":executor,"token":token}),
        StatusCode::CREATED,
    )
    .await;
    let budget_path = format!("/v1/projects/{project}/budget");
    call(
        &app,
        "PUT",
        &budget_path,
        ADMIN,
        json!({"limitNanoUsd":70}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/admin/model-rates",
        ADMIN,
        json!({
            "provider":"executor-ledger","model":"test","version":"v1",
            "nanoUsdPerToken":{"input":10,"output":20,"cacheRead":2,"cacheWrite":4},
        }),
        StatusCode::NO_CONTENT,
    )
    .await;
    let poll_body = json!({"executorId":executor,"localInstance":instance});
    let poll_path = format!("/v1/project-executor/{project}/poll");
    for (path, credential) in [
        (poll_path.clone(), &token),
        (
            format!("/v1/project-executor/{foreign}/poll"),
            &foreign_token,
        ),
    ] {
        assert_eq!(
            call(
                &app,
                "POST",
                &path,
                credential,
                poll_body.clone(),
                StatusCode::OK
            )
            .await["tasks"],
            json!([])
        );
    }
    let submitted = call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        json!({
            "project":project,"requestId":"ledger-task","outcome":"Meter implementation."
        }),
        StatusCode::ACCEPTED,
    )
    .await;
    let task_id = submitted["id"].as_str().unwrap();
    let database = sqlx::PgPool::connect(&url).await.unwrap();
    let local_id: String = sqlx::query_scalar(
        "SELECT local_request->>'requestId' FROM pika_implementation_tasks WHERE id=$1",
    )
    .bind(task_id)
    .fetch_one(&database)
    .await
    .unwrap();
    let base = format!("/v1/project-executor/{project}/model-requests");
    let reservation_path = format!("{base}/model-call/reservation");
    let second_path = format!("{base}/next-call/reservation");
    let settlement_path = format!("{base}/model-call/settlement");
    let reservation = json!({
        "executorId":executor,"localInstance":instance,"localRequestId":local_id,
        "provider":"executor-ledger","model":"test","version":"v1",
        "estimate":{"input":3,"output":2,"cacheRead":0,"cacheWrite":0}
    });
    call(
        &app,
        "PUT",
        &reservation_path,
        &token,
        reservation.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    let polled = call(
        &app,
        "POST",
        &poll_path,
        &token,
        poll_body.clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(polled["tasks"][0]["localRequest"]["requestId"], local_id);

    call(
        &app,
        "PUT",
        &reservation_path,
        OTHER,
        reservation.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let mut wrong_instance = reservation.clone();
    wrong_instance["localInstance"] = json!("bd".repeat(16));
    call(
        &app,
        "PUT",
        &reservation_path,
        &token,
        wrong_instance,
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("/v1/project-executor/{foreign}/model-requests/model-call/reservation"),
        &foreign_token,
        reservation.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    for _ in 0..2 {
        call(
            &app,
            "PUT",
            &reservation_path,
            &token,
            reservation.clone(),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    let denied = call(
        &app,
        "PUT",
        &second_path,
        &token,
        reservation.clone(),
        StatusCode::PAYMENT_REQUIRED,
    )
    .await;
    assert_eq!(denied["requiredNanoUsd"], "70");
    let ledger: (String, Value) = sqlx::query_as(
        "SELECT run,lease_owner FROM pika_model_requests WHERE project=$1 AND id='model-call'",
    )
    .bind(project)
    .fetch_one(&database)
    .await
    .unwrap();
    assert_eq!(ledger.0, task_id);
    assert_eq!(ledger.1["kind"], "project_executor");
    assert_eq!(ledger.1["local_request_id"], local_id);
    assert_eq!(ledger.1["local_instance"], instance);
    assert!(ledger.1.get("key").is_none());

    call(
        &app,
        "PUT",
        &format!("/v1/projects/{project}/executor/grant/1/token"),
        ADMIN,
        json!({"token":rotated_token}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &reservation_path,
        &token,
        reservation.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "PUT",
        &reservation_path,
        &rotated_token,
        reservation.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let token = rotated_token;

    call(
        &app,
        "POST",
        &format!("/v1/tasks/{task_id}/cancel"),
        ADMIN,
        json!({}),
        StatusCode::ACCEPTED,
    )
    .await;
    call(
        &app,
        "PUT",
        &second_path,
        &token,
        reservation.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    let cancel = call(&app, "POST", &poll_path, &token, poll_body, StatusCode::OK).await;
    call(
        &app,
        "POST",
        &format!("/v1/project-executor/{project}/{task_id}/sync"),
        &token,
        json!({
            "executorId":executor,"localInstance":instance,"after":0,
            "observation":{"phase":"cancelled","state":"cancelled"},
            "events":[{"cursor":1,"phase":"cancelled","state":"cancelled"}],
            "actionId":cancel["tasks"][0]["action"]["id"],
        }),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &reservation_path,
        &token,
        reservation,
        StatusCode::CONFLICT,
    )
    .await;

    let mut settlement = json!({"executorId":executor,"localInstance":instance,"localRequestId":local_id,"usage":null});
    call(
        &app,
        "PUT",
        &settlement_path,
        OTHER,
        settlement.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "PUT",
        &settlement_path,
        &token,
        settlement.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    settlement["usage"] = json!({"input":0,"output":1,"cacheRead":2,"cacheWrite":1});
    for _ in 0..2 {
        call(
            &app,
            "PUT",
            &settlement_path,
            &token,
            settlement.clone(),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    settlement["usage"]["output"] = json!(2);
    call(
        &app,
        "PUT",
        &settlement_path,
        &token,
        settlement,
        StatusCode::CONFLICT,
    )
    .await;
    let summary = call(
        &app,
        "GET",
        &format!("{budget_path}?run={task_id}"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(summary["usage"]["estimatedCostNanoUsd"], "28");
    assert_eq!(summary["budget"]["reservedNanoUsd"], "0");
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn budget_serializes_reservations_and_settles_usage_once() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let project = "/v1/projects/budget-test";
    let budget = format!("{project}/budget");
    let rate = "/v1/admin/model-rates";
    let units = json!({"input":10,"output":20,"cacheRead":2,"cacheWrite":4});
    call(
        &app,
        "PUT",
        project,
        ADMIN,
        json!({"name":"Budget test"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        rate,
        ADMIN,
        json!({"provider":"test","model":"family/model","version":"v1","nanoUsdPerToken":units}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let new_rates = json!({"input":100,"output":200,"cacheRead":20,"cacheWrite":40});
    call(
        &app, "PUT", rate, ADMIN,
        json!({"provider":"test","model":"family/model","version":"v1","nanoUsdPerToken":new_rates}),
        StatusCode::CONFLICT,
    ).await;
    call(
        &app, "PUT", rate, ADMIN,
        json!({"provider":"test","model":"family/model","version":"v2","nanoUsdPerToken":new_rates}),
        StatusCode::NO_CONTENT,
    ).await;
    call(
        &app,
        "PUT",
        &budget,
        ADMIN,
        json!({"limitNanoUsd":100}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &budget,
        ADMIN,
        json!({}),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    let reservation = json!({"run":"review-1","provider":"test","model":"family/model","version":"v1",
        "estimate":{"input":3,"output":2,"cacheRead":0,"cacheWrite":0}});
    let reserve = |id: &'static str| {
        let request = Request::builder()
            .method("PUT")
            .uri(format!("{project}/model-requests/{id}/reservation"))
            .header("authorization", format!("Bearer {ADMIN}"))
            .header("content-type", "application/json")
            .body(Body::from(reservation.to_string()))
            .unwrap();
        app.clone().oneshot(request)
    };
    let (a, b) = tokio::join!(reserve("req-a"), reserve("req-b"));
    let statuses = [a.unwrap().status(), b.unwrap().status()];
    assert!(statuses.contains(&StatusCode::NO_CONTENT));
    assert!(statuses.contains(&StatusCode::PAYMENT_REQUIRED));
    let (winner, waiting) = if statuses[0] == StatusCode::NO_CONTENT {
        ("req-a", "req-b")
    } else {
        ("req-b", "req-a")
    };
    assert_eq!(
        reserve(winner).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    let settlement = format!("{project}/model-requests/{winner}/settlement");
    call(
        &app,
        "PUT",
        &settlement,
        ADMIN,
        json!({}),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    call(
        &app,
        "PUT",
        &settlement,
        ADMIN,
        json!({"usage":null}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let held = call(&app, "GET", &budget, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(held["budget"]["reservedNanoUsd"], "70");
    assert_eq!(held["usage"]["unknownRequests"], 1);
    let known = json!({"usage":{"input":0,"output":1,"cacheRead":2,"cacheWrite":1}});
    call(
        &app,
        "PUT",
        &settlement,
        ADMIN,
        known.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &settlement,
        ADMIN,
        known,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &settlement,
        ADMIN,
        json!({"usage":null}),
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(
        reserve(waiting).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    let query = format!("{budget}?run=review-1");
    let summary = call(&app, "GET", &query, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(summary["budget"]["estimatedSpentNanoUsd"], "28");
    assert_eq!(summary["budget"]["reservedNanoUsd"], "70");
    assert_eq!(summary["budget"]["availableNanoUsd"], "2");
    assert_eq!(summary["usage"]["tokens"]["cacheRead"], "2");
    assert_eq!(summary["usage"]["unknownRequests"], 0);
    let outside_run = call(
        &app,
        "GET",
        &format!("{budget}?run=other"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(outside_run["budget"], summary["budget"]);
    assert_eq!(outside_run["usage"]["estimatedCostNanoUsd"], "0");
    let resumed = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    assert_eq!(
        call(&resumed, "GET", &query, ADMIN, Value::Null, StatusCode::OK).await,
        summary
    );
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: &str,
    body: Value,
    status: StatusCode,
) -> Value {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let actual = response.status();
    let json_response = response
        .headers()
        .get("content-type")
        .is_some_and(|value| value.as_bytes().starts_with(b"application/json"));
    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        actual,
        status,
        "{method} {path}: {}",
        String::from_utf8_lossy(&body)
    );
    if body.is_empty() {
        Value::Null
    } else if json_response {
        serde_json::from_slice(&body).unwrap()
    } else {
        Value::String(String::from_utf8_lossy(&body).into_owned())
    }
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn issue_templates_are_project_scoped_versioned_and_archivable() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let assets = env::temp_dir().join(format!("pika-template-web-{}", std::process::id()));
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("central.html"), "<title>Templates</title>").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_workspace_ui(&assets, OTHER)
        .unwrap()
        .router();
    let base = "/v1/projects/alpha/issue-templates";
    let path = format!("{base}/bug-report");
    let state = format!("{path}/archival");
    let other_base = "/v1/projects/beta/issue-templates";
    for (project, name) in [("alpha", "Alpha"), ("beta", "Beta")] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}"),
            ADMIN,
            json!({"name":name}),
            StatusCode::CREATED,
        )
        .await;
    }
    call(
        &app,
        "GET",
        base,
        GRANT,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "GET",
        "/v1/projects/missing/issue-templates",
        OTHER,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;
    assert_eq!(
        call(&app, "GET", base, OTHER, Value::Null, StatusCode::OK).await,
        json!({"templates":[],"nextCursor":null}),
    );
    let fields = json!({
        "name":"Bug report", "title":"", "description":"## Steps\n\n## Expected",
        "criteria":"Reproduce the bug with a test.", "status":"todo", "priority":"high",
    });
    let mut expected = fields.clone();
    expected["id"] = json!("bug-report");
    expected["version"] = json!(1);
    expected["archived"] = json!(false);
    let mut padded = fields.clone();
    padded["name"] = json!("  Bug report  ");
    for (payload, status) in [
        (padded, StatusCode::CREATED),
        (fields.clone(), StatusCode::OK),
    ] {
        assert_eq!(
            call(&app, "PUT", &path, OTHER, payload, status).await,
            expected
        );
    }
    let mut different_case = fields.clone();
    different_case["name"] = json!("BUG REPORT");
    call(
        &app,
        "PUT",
        &format!("{base}/name-collision"),
        OTHER,
        different_case,
        StatusCode::CONFLICT,
    )
    .await;
    let mut edit = fields.clone();
    edit["version"] = json!(1);
    edit["description"] = json!("");
    call(
        &app,
        "PUT",
        &format!("{other_base}/bug-report"),
        OTHER,
        edit.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{other_base}/bug-report"),
        OTHER,
        fields.clone(),
        StatusCode::CREATED,
    )
    .await;
    expected["version"] = json!(2);
    expected["description"] = json!("");
    for _ in 0..2 {
        assert_eq!(
            call(&app, "PUT", &path, OTHER, edit.clone(), StatusCode::OK).await,
            expected
        );
    }
    let mut stale = edit.clone();
    stale["description"] = json!("This stale edit cannot replace the last save.");
    call(&app, "PUT", &path, OTHER, stale, StatusCode::CONFLICT).await;

    expected["version"] = json!(3);
    expected["archived"] = json!(true);
    for _ in 0..2 {
        assert_eq!(
            call(
                &app,
                "PUT",
                &state,
                OTHER,
                json!({"version":2,"archived":true}),
                StatusCode::OK
            )
            .await,
            expected,
        );
    }
    assert_eq!(
        call(&app, "GET", base, OTHER, Value::Null, StatusCode::OK).await,
        json!({"templates":[],"nextCursor":null}),
    );
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{base}?includeArchived=true"),
            OTHER,
            Value::Null,
            StatusCode::OK
        )
        .await,
        json!({"templates":[expected],"nextCursor":null}),
    );
    edit["version"] = json!(2);
    call(&app, "PUT", &path, OTHER, edit, StatusCode::CONFLICT).await;
    expected["version"] = json!(4);
    expected["archived"] = json!(false);
    assert_eq!(
        call(
            &app,
            "PUT",
            &state,
            OTHER,
            json!({"version":3,"archived":false}),
            StatusCode::OK
        )
        .await,
        expected,
    );

    for index in 0..100 {
        let mut payload = fields.clone();
        payload["name"] = json!(format!("Fixture {index}"));
        call(
            &app,
            "PUT",
            &format!("{base}/page-{index:03}"),
            ADMIN,
            payload,
            StatusCode::CREATED,
        )
        .await;
    }
    let page = call(&app, "GET", base, OTHER, Value::Null, StatusCode::OK).await;
    assert_eq!(page["templates"].as_array().unwrap().len(), 100);
    assert_eq!(page["templates"][0], expected);
    assert_eq!(page["nextCursor"], "page-098");
    let next = call(
        &app,
        "GET",
        &format!("{base}?after=page-098"),
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(next["templates"].as_array().unwrap().len(), 1);
    assert_eq!(next["templates"][0]["id"], "page-099");
    assert!(next["nextCursor"].is_null());
    std::fs::remove_dir_all(assets).unwrap();
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn review_admission_rejects_display_only_diffs_without_reserving_a_task() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let project = "review-patch-format";
    call(
        &app,
        "PUT",
        &format!("/v1/projects/{project}"),
        ADMIN,
        json!({"name":"Review patch format"}),
        StatusCode::CREATED,
    )
    .await;

    let revision = "a".repeat(40);
    let external = "settings --- Text\n1 old  1 new\n";
    let patch = "diff --git a/settings b/settings\n--- a/settings\n+++ b/settings\n@@ -1 +1 @@\n-old\n+new\n";
    for (input, expected) in [
        (external, StatusCode::BAD_REQUEST),
        (
            "diff --git a/settings b/settings\n",
            StatusCode::BAD_REQUEST,
        ),
        (patch, StatusCode::ACCEPTED),
    ] {
        call(
            &app,
            "POST",
            "/v1/tasks",
            ADMIN,
            json!({
                "requestId":"patch-format-retry", "project":project, "outcome":"Review settings",
                "review":{"revision":revision,"patch":input}
            }),
            expected,
        )
        .await;
    }

    for (id, patch, expected) in [
        ("external", external, StatusCode::BAD_REQUEST),
        (
            "plain-unified",
            "--- settings\n+++ settings\n@@ -1 +1 @@\n-old\n+new\n",
            StatusCode::CREATED,
        ),
        (
            "format-patch",
            "From: Author <author@example.test>\nSubject: [PATCH] Update settings\n\n---\n settings | 2 +-\n\ndiff --git a/settings b/settings\n--- a/settings\n+++ b/settings\n@@ -1 +1 @@\n-old\n+new\n",
            StatusCode::CREATED,
        ),
        (
            "renamed",
            "diff --git a/settings b/config\nsimilarity index 100%\nrename from settings\nrename to config\n",
            StatusCode::CREATED,
        ),
        (
            "mode",
            "diff --git a/settings b/settings\nold mode 100644\nnew mode 100755\n",
            StatusCode::CREATED,
        ),
    ] {
        call(
            &app,
            "POST",
            "/v1/reviews",
            ADMIN,
            json!({"id":id,"project":project,"revision":revision,"patch":patch,"prompt":"Review."}),
            expected,
        )
        .await;
    }
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn review_snapshots_are_immutable_and_fenced_by_the_lease() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sha2::{Digest, Sha256};

    async fn raw(
        app: &Router,
        method: &str,
        path: &str,
        token: &str,
        bytes: Vec<u8>,
        status: StatusCode,
    ) -> axum::body::Bytes {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from(bytes))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let actual = response.status();
        let body = response.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(
            actual,
            status,
            "{method} {path}: {}",
            String::from_utf8_lossy(&body)
        );
        body
    }

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let project = "snapshot-project";
    let revision = "a".repeat(40);
    let mut manifest = json!({"version":1,"revision":revision,"files":[
        {"path":"src/readme","mode":"100644","contentBase64":"AP8="},
        {"path":"bin/test","mode":"100755","contentBase64":""},
        {"path":"link","mode":"120000","contentBase64":"c3JjL3JlYWRtZQ=="},
        {"path":"module","mode":"160000","objectId":"b".repeat(40)}
    ]});
    let mut original = serde_json::to_vec_pretty(&manifest).unwrap();
    original.resize(2 * 1024 * 1024 + 1, b' ');
    let sha = hex::encode(Sha256::digest(&original));
    let upload = format!("/v1/projects/{project}/review-snapshots/{sha}");
    for (token, expected) in [
        (DEVICE, StatusCode::UNAUTHORIZED),
        (ADMIN, StatusCode::CREATED),
        (ADMIN, StatusCode::OK),
    ] {
        raw(&app, "PUT", &upload, token, original.clone(), expected).await;
    }
    let oversized = vec![b' '; 32 * 1024 * 1024 + 1];
    raw(
        &app,
        "PUT",
        &upload,
        ADMIN,
        oversized,
        StatusCode::PAYLOAD_TOO_LARGE,
    )
    .await;
    manifest["files"][0]["contentBase64"] = json!("eQ==");
    let updated = serde_json::to_vec(&manifest).unwrap();
    raw(
        &app,
        "PUT",
        &upload,
        ADMIN,
        updated.clone(),
        StatusCode::BAD_REQUEST,
    )
    .await;
    let updated_sha = hex::encode(Sha256::digest(&updated));
    raw(
        &app,
        "PUT",
        &format!("/v1/projects/{project}/review-snapshots/{updated_sha}"),
        ADMIN,
        updated,
        StatusCode::CREATED,
    )
    .await;
    for files in [
        json!([manifest["files"][0], manifest["files"][0]]),
        json!([manifest["files"][0], {"path":"src","mode":"100644","contentBase64":""}]),
        json!([{"path":"src/../escape","mode":"100644","contentBase64":""}]),
        json!([{"path":"src/.GIT/config","mode":"100644","contentBase64":""}]),
        json!([{"path":"src/readme","mode":"100644","contentBase64":"@"}]),
        json!([{"path":"module","mode":"160000","objectId":"b".repeat(64)}]),
    ] {
        let bytes =
            serde_json::to_vec(&json!({"version":1,"revision":revision,"files":files})).unwrap();
        let digest = hex::encode(Sha256::digest(&bytes));
        raw(
            &app,
            "PUT",
            &format!("/v1/projects/{project}/review-snapshots/{digest}"),
            ADMIN,
            bytes,
            StatusCode::BAD_REQUEST,
        )
        .await;
    }

    let mut review = json!({"id":"snapshot-review","project":project,"revision":revision,
        "patch":"diff --git a/a b/a\nnew file mode 100644\nindex 0000000..e69de29\n","prompt":"Check behavior.","sourceSnapshotSha256":sha});
    let mut other_review = review.clone();
    other_review["project"] = json!("other-snapshot-project");
    let review_path = "/v1/reviews";
    call(
        &app,
        "POST",
        review_path,
        ADMIN,
        other_review,
        StatusCode::NOT_FOUND,
    )
    .await;
    let mut other_revision = review.clone();
    other_revision["revision"] = json!("c".repeat(40));
    call(
        &app,
        "POST",
        review_path,
        ADMIN,
        other_revision,
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "POST",
        review_path,
        ADMIN,
        review.clone(),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "POST",
        review_path,
        ADMIN,
        review.clone(),
        StatusCode::OK,
    )
    .await;
    review["sourceSnapshotSha256"] = json!(updated_sha);
    call(
        &app,
        "POST",
        review_path,
        ADMIN,
        review,
        StatusCode::CONFLICT,
    )
    .await;

    let token = "c9".repeat(32);
    let other_token = "d9".repeat(32);
    for (device, grant, credential) in [
        ("snapshot-device", "a9", &token),
        ("snapshot-other", "b9", &other_token),
    ] {
        let enroll = grant.repeat(32);
        call(&app, "PUT", &format!("/v1/admin/devices/{device}"), ADMIN,
            json!({"enrollment_token":enroll,"projects":[project],"profiles":["orchestrator","correctness","tests"],"capacity":3}), StatusCode::CREATED).await;
        call(
            &app,
            "POST",
            &format!("/v1/devices/{device}/enroll"),
            &enroll,
            json!({"credential":credential}),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    let claim = "/v1/devices/snapshot-device/claim";
    let complete = "/v1/devices/snapshot-device/complete";
    let download = format!("/v1/devices/snapshot-device/review-snapshots/{sha}");
    let worker = |profile| json!({"worker":profile,"profiles":[profile],"capacity":3});
    let artifact = |job: &Value| -> Value {
        let content = job["job"]["input"]["artifact"]["content_base64"]
            .as_str()
            .unwrap();
        serde_json::from_slice(&STANDARD.decode(content).unwrap()).unwrap()
    };
    let result = |job: &Value, mut output: Value| {
        output["artifactSha256"] = job["job"]["input"]["artifact"]["sha256"].clone();
        output["revision"] = json!(revision);
        output["sessionId"] = json!("snapshot-session");
        output["span"] = json!({"spanId":"1111111111111111","traceId":artifact(job)["traceId"]});
        json!({"key":job["key"],"result":{"state":"succeeded","output":output}})
    };

    service.advance_reviews().await.unwrap();
    let plan = call(
        &app,
        "POST",
        claim,
        &token,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    assert!(plan["job"]["input"].get("sourceSnapshotSha256").is_none());
    assert!(artifact(&plan).get("sourceSnapshotSha256").is_none());
    assert_eq!(artifact(&plan)["workflow"], "review");
    call(
        &app,
        "POST",
        &download,
        &token,
        plan["key"].clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "POST",
        complete,
        &token,
        result(
            &plan,
            json!({"actions":[{"type":"swarm","workflow":"review","workers":[
                review_brief("correctness", "Check source."),
                review_brief("tests", "Run tests.")
            ]}]}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let correctness = call(
        &app,
        "POST",
        claim,
        &token,
        worker("correctness"),
        StatusCode::OK,
    )
    .await;
    let tests = call(&app, "POST", claim, &token, worker("tests"), StatusCode::OK).await;
    for job in [&correctness, &tests] {
        assert_eq!(job["job"]["input"]["sourceSnapshotSha256"], sha);
        assert_eq!(artifact(job)["sourceSnapshotSha256"], sha);
        assert_eq!(
            raw(
                &app,
                "POST",
                &download,
                &token,
                serde_json::to_vec(&job["key"]).unwrap(),
                StatusCode::OK
            )
            .await,
            original
        );
    }
    call(
        &app,
        "POST",
        &download,
        ADMIN,
        correctness["key"].clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "POST",
        &download,
        &other_token,
        correctness["key"].clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let other_device = format!("/v1/devices/snapshot-other/review-snapshots/{sha}");
    call(
        &app,
        "POST",
        &other_device,
        &other_token,
        correctness["key"].clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let other_snapshot = format!("/v1/devices/snapshot-device/review-snapshots/{updated_sha}");
    call(
        &app,
        "POST",
        &other_snapshot,
        &token,
        correctness["key"].clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let mut wrong_worker = correctness["key"].clone();
    wrong_worker["worker"] = json!("other");
    call(
        &app,
        "POST",
        &download,
        &token,
        wrong_worker,
        StatusCode::CONFLICT,
    )
    .await;
    let mut wrong_generation = correctness["key"].clone();
    wrong_generation["generation"] = json!(2);
    call(
        &app,
        "POST",
        &download,
        &token,
        wrong_generation,
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "POST",
        &download,
        &token,
        json!({"key":correctness["key"]}),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;

    call(&app, "POST", complete, &token, result(&correctness, json!({
        "sourceSnapshotSha256":updated_sha,"report":{"profile":"correctness","evidence":[],"findings":[]}
    })), StatusCode::NO_CONTENT).await;
    call(
        &app,
        "POST",
        &download,
        &token,
        correctness["key"].clone(),
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "POST",
        complete,
        &token,
        result(
            &tests,
            json!({
                "sourceSnapshotSha256":sha,"report":{"profile":"tests","evidence":[],"findings":[]}
            }),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let synthesis = call(
        &app,
        "POST",
        claim,
        &token,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    assert!(
        synthesis["job"]["input"]
            .get("sourceSnapshotSha256")
            .is_none()
    );
    assert!(artifact(&synthesis).get("sourceSnapshotSha256").is_none());
    assert_eq!(
        artifact(&synthesis)["failedProfiles"],
        json!(["correctness"])
    );
    assert_eq!(artifact(&synthesis)["reports"][0]["profile"], "tests");

    call(
        &app,
        "POST",
        "/v1/jobs",
        ADMIN,
        json!({"id":"snapshot-direct-job","project":project,"profile":"orchestrator",
               "input":{"sourceSnapshotSha256":sha},"max_attempts":1}),
        StatusCode::CREATED,
    )
    .await;
    let direct = call(
        &app,
        "POST",
        claim,
        &token,
        json!({"worker":"direct","profiles":["orchestrator"],"capacity":3}),
        StatusCode::OK,
    )
    .await;
    assert_eq!(direct["job"]["id"], "snapshot-direct-job");
    assert_eq!(
        raw(
            &app,
            "POST",
            &download,
            &token,
            serde_json::to_vec(&direct["key"]).unwrap(),
            StatusCode::OK
        )
        .await,
        original
    );
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn snapshot_only_review_binds_source_and_projects_grounded_results() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sha2::{Digest, Sha256};

    use review_session_helpers::{SessionDevice, artifact_input, checkpoint, completion, save};

    const PROJECT: &str = "snapshot-only-project";
    const REVISION: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const SESSION: &str = "30000000-0000-4000-8000-000000000001";
    const REVIEWER: SessionDevice = SessionDevice {
        id: "snapshot-only-device",
        token: DEVICE,
    };
    const SOURCE: &str = "source private unrelated line";
    const PAYLOAD: &str = "private arbitrary worker output";
    const INVALID_FINDING: &str = "forged finding cited bytes from a symlink";
    const WORKFLOW: &str = "source-only";
    const CAPABILITY: &str = "review.snapshot-only";
    const TASK: &str = "/v1/tasks/task-source-only";
    const SWARM: &str = r#"
[workflows.source-only]
coordinator = "orchestrator"
workers = [{ slot = "behavior", agent = "correctness" }, { slot = "regression", agent = "tests" }]
concurrency = 2
aggregation = "review-findings"
resumeSession = true
durableWaits = true
"#;

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_review_swarm(SWARM)
        .unwrap();
    let app = service.router();
    for project in [PROJECT, "unrelated-project"] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}"),
            ADMIN,
            json!({"name":project}),
            StatusCode::CREATED,
        )
        .await;
    }
    let source = json!({"version":1,"revision":REVISION,"files":[
        {"path":"src/handler.txt","mode":"100644",
         "contentBase64":STANDARD.encode(format!("{SOURCE}\r\n  let café = 1;\r\nreturn café;\r\n"))},
        {"path":"src/link.txt","mode":"120000","contentBase64":STANDARD.encode("handler.txt")},
        {"path":"src/opaque.bin","mode":"100644","contentBase64":STANDARD.encode("text\0bytes")},
    ]});
    let digest = hex::encode(Sha256::digest(source.to_string()));
    let upload = format!("/v1/projects/{PROJECT}/review-snapshots/{digest}");
    call(
        &app,
        "PUT",
        &upload,
        ADMIN,
        source.clone(),
        StatusCode::CREATED,
    )
    .await;
    let mut modified = source.clone();
    modified["files"][0]["contentBase64"] = json!(STANDARD.encode("rewritten source"));
    call(
        &app,
        "PUT",
        &upload,
        ADMIN,
        modified,
        StatusCode::BAD_REQUEST,
    )
    .await;

    let direct = json!({"id":"source-only-direct","project":PROJECT,"revision":REVISION,
        "workflow":WORKFLOW,"sourceSnapshotSha256":digest,"prompt":"Review immutable source."});
    let task = json!({"requestId":"source-only","project":PROJECT,"outcome":"Review immutable source.",
        "criteria":["The source introduces the value.","The binary bytes are checked.",
                    "The return reads the selected value."],
        "review":{"workflow":WORKFLOW,"revision":REVISION,"sourceSnapshotSha256":digest}});
    for (path, original) in [("/v1/reviews", &direct), ("/v1/tasks", &task)] {
        let mut absent = original.clone();
        if path == "/v1/tasks" {
            absent["review"]
                .as_object_mut()
                .unwrap()
                .remove("sourceSnapshotSha256");
        } else {
            absent
                .as_object_mut()
                .unwrap()
                .remove("sourceSnapshotSha256");
        }
        call(&app, "POST", path, ADMIN, absent, StatusCode::BAD_REQUEST).await;

        for (field, value, status) in [
            ("revision", json!("b".repeat(40)), StatusCode::NOT_FOUND),
            ("patch", json!("display-only text"), StatusCode::BAD_REQUEST),
            ("patch", json!(""), StatusCode::BAD_REQUEST),
            ("patch", Value::Null, StatusCode::UNPROCESSABLE_ENTITY),
        ] {
            let mut request = original.clone();
            if path == "/v1/tasks" {
                request["review"][field] = value;
            } else {
                request[field] = value;
            }
            call(&app, "POST", path, ADMIN, request, status).await;
        }
        let mut foreign = original.clone();
        foreign["project"] = json!("unrelated-project");
        call(&app, "POST", path, ADMIN, foreign, StatusCode::NOT_FOUND).await;
    }
    let task = call(&app, "POST", "/v1/tasks", ADMIN, task, StatusCode::ACCEPTED).await;
    assert_eq!(task["sourceSnapshotSha256"], digest);
    call(
        &app,
        "PUT",
        &format!("/v1/admin/devices/{}", REVIEWER.id),
        ADMIN,
        json!({"enrollment_token":GRANT,"projects":[PROJECT],
              "profiles":["orchestrator","correctness","tests"],"capacity":3}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "POST",
        &format!("/v1/devices/{}/enroll", REVIEWER.id),
        GRANT,
        json!({"credential":REVIEWER.token}),
        StatusCode::NO_CONTENT,
    )
    .await;

    let claim = async |profile: &str, capabilities: &[&str], status| {
        REVIEWER
            .request(
                &app,
                "POST",
                "claim",
                json!({"worker":profile,"profiles":[profile],"capacity":3,
                  "profile_capabilities":{profile:capabilities}}),
                status,
            )
            .await
    };
    let finish = async |assignment: &Value, result: Value| {
        REVIEWER
            .request(
                &app,
                "POST",
                "complete",
                completion(assignment, SESSION, result),
                StatusCode::NO_CONTENT,
            )
            .await;
    };
    let finish_lead = async |assignment: &Value, history: &[&str], action: Value| {
        REVIEWER
            .request(
                &app,
                "PUT",
                "review-sessions",
                save(&assignment["key"], checkpoint(SESSION, history)),
                StatusCode::NO_CONTENT,
            )
            .await;
        finish(assignment, json!({"actions":[action]})).await;
    };
    let lead = ["review.session", "review.wait", CAPABILITY];
    service.advance_reviews().await.unwrap();
    claim("orchestrator", &lead[..2], StatusCode::NO_CONTENT).await;
    let plan = claim("orchestrator", &lead, StatusCode::OK).await;
    let data = artifact_input(&plan);
    assert_eq!(data["sourceOnly"], true);
    assert!(data.get("patch").is_none());
    assert!(data.get("sourceSnapshotSha256").is_none());
    let download = format!("review-snapshots/{digest}");
    REVIEWER
        .request(
            &app,
            "POST",
            &download,
            plan["key"].clone(),
            StatusCode::UNAUTHORIZED,
        )
        .await;
    finish_lead(&plan, &["plan"], json!({
        "type":"swarm","workflow":WORKFLOW,
        "workers":[review_brief("behavior", "Check behavior."),review_brief("regression", "Check the source.")],
        "wait":{"afterCursor":data["waitCursor"],"slot":"behavior"},
    })).await;
    service.advance_reviews().await.unwrap();
    claim("correctness", &[], StatusCode::NO_CONTENT).await;
    let invalid = claim("correctness", &[CAPABILITY], StatusCode::OK).await;
    let grounded = claim("tests", &[CAPABILITY], StatusCode::OK).await;
    for worker in [&invalid, &grounded] {
        let data = artifact_input(worker);
        assert!(data.get("patch").is_none());
        assert_eq!(data["sourceOnly"], true);
        assert_eq!(data["sourceSnapshotSha256"], digest);
        assert_eq!(worker["job"]["input"]["sourceSnapshotSha256"], digest);
        let fetched = REVIEWER
            .request(
                &app,
                "POST",
                &download,
                worker["key"].clone(),
                StatusCode::OK,
            )
            .await;
        assert_eq!(fetched, source);
    }
    let link = json!({"file":"src/link.txt","line":1,"evidence":"handler.txt"});
    finish(
        &invalid,
        json!({"sourceSnapshotSha256":digest,"privatePayload":PAYLOAD,"report":{
            "profile":"correctness","evidence":[link],
            "findings":[{"file":"src/link.txt","line":1,"evidence":"handler.txt",
                         "severity":"warning","message":INVALID_FINDING}],
        }}),
    )
    .await;
    service.advance_reviews().await.unwrap();
    let wake = claim("orchestrator", &lead, StatusCode::OK).await;
    let data = artifact_input(&wake);
    assert_eq!(data["phase"], "wake");
    assert_eq!(data["sourceOnly"], true);
    assert_eq!(data["event"]["slot"], "behavior");
    assert!(data["event"].get("report").is_none(), "{data}");
    finish_lead(
        &wake,
        &["plan", "rejected report"],
        json!({
            "type":"wait","afterCursor":data["waitCursor"],"slot":"regression",
        }),
    )
    .await;
    service.advance_reviews().await.unwrap();

    let finding = json!({"file":"src/handler.txt","line":2,"evidence":"let café = 1;",
                         "severity":"warning","message":"Check the selected value."});
    finish(&grounded, json!({"sourceSnapshotSha256":digest,"privatePayload":PAYLOAD,"report":{
        "profile":"tests",
        "evidence":[{"file":"src/handler.txt","line":2,"evidence":"let café = 1;","untrusted":PAYLOAD}],
        "findings":[finding],
        "extra":PAYLOAD,
        "assessments":[
            {"criterionId":"criterion-1","status":"passed","reason":"The value is declared.",
             "evidence":{"file":"src/handler.txt","line":2,"excerpt":"let café = 1;"}},
            {"criterionId":"criterion-2","status":"passed","reason":"The bytes agree.",
             "evidence":{"file":"src/opaque.bin","line":1,"excerpt":"text"}},
            {"criterionId":"criterion-3","status":"passed","reason":"The return expression agrees.",
             "evidence":{"file":"src/handler.txt","line":2,"excerpt":"return café;"}},
        ],
    }})).await;
    service.advance_reviews().await.unwrap();
    let wake = claim("orchestrator", &lead, StatusCode::OK).await;
    let wake_data = artifact_input(&wake);
    assert_eq!(wake_data["phase"], "wake");
    assert_eq!(wake_data["event"]["slot"], "regression");
    assert_eq!(wake_data["event"]["report"]["findings"], json!([finding]));
    assert!(!wake_data.to_string().contains(PAYLOAD));
    finish_lead(
        &wake,
        &["plan", "rejected report", "accepted report"],
        json!({"type":"continue"}),
    )
    .await;
    service.advance_reviews().await.unwrap();
    let synth = claim("orchestrator", &lead, StatusCode::OK).await;
    let data = artifact_input(&synth);
    assert_eq!(data["phase"], "synthesize");
    assert_eq!(data["sourceOnly"], true);
    assert_eq!(data["failedSlots"], json!(["behavior"]));
    assert_eq!(data["reports"].as_array().unwrap().len(), 1);
    assert_eq!(data["reports"][0]["findings"], json!([finding]));
    assert_eq!(data["criterionResults"][0]["status"], "passed");
    assert_eq!(data["criterionResults"][1]["status"], "unverified");
    assert_eq!(data["criterionResults"][2]["status"], "unverified");
    for private in [PAYLOAD, SOURCE, INVALID_FINDING] {
        assert!(!data.to_string().contains(private));
    }
    finish_lead(
        &synth,
        &["plan", "rejected report", "accepted report", "synthesis"],
        json!({"type":"finalize","findings":[finding]}),
    )
    .await;
    service.advance_reviews().await.unwrap();

    let terminal = call(&app, "GET", TASK, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(terminal["phase"], "partial");
    assert_eq!(terminal["findings"], json!([finding]));
    assert_eq!(
        terminal["stages"]["behavior"]["reportVerdict"],
        "unsupported_citation"
    );
    assert!(terminal["stages"]["behavior"]["attempts"][0]["output"].is_null());
    assert_eq!(
        terminal["stages"]["regression"]["attempts"][0]["output"]["report"]["findings"],
        json!([finding])
    );
    for stage in ["plan", "wake.r1", "wake.r2", "synthesis"] {
        assert!(terminal["stages"][stage]["attempts"][0]["output"].is_null());
    }
    let events = call(
        &app,
        "GET",
        &format!("{TASK}/events"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    for view in [&terminal, &events] {
        for private in [PAYLOAD, SOURCE, INVALID_FINDING] {
            assert!(!view.to_string().contains(private));
        }
    }
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        direct,
        StatusCode::CREATED,
    )
    .await;
    let direct = call(
        &app,
        "GET",
        "/v1/reviews/source-only-direct",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(direct["sourceSnapshotSha256"], digest);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn enrolled_device_runs_only_granted_work() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let register = "/v1/admin/devices/device-a";
    let enroll = "/v1/devices/device-a/enroll";
    let claim = "/v1/devices/device-a/claim";
    let grant =
        json!({"enrollment_token":GRANT,"projects":["pika"],"profiles":["isolated"],"capacity":1});
    let capabilities = json!({"worker":"one","profiles":["isolated","other"],"capacity":3});
    let identity = json!({"credential":DEVICE});
    call(
        &service,
        "PUT",
        register,
        OTHER,
        grant.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "POST",
        claim,
        DEVICE,
        capabilities.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "PUT",
        register,
        ADMIN,
        grant.clone(),
        StatusCode::CREATED,
    )
    .await;
    call(
        &service,
        "PUT",
        register,
        ADMIN,
        grant.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        enroll,
        GRANT,
        identity.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        enroll,
        GRANT,
        identity.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        enroll,
        GRANT,
        json!({"credential":OTHER}),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "POST",
        claim,
        GRANT,
        capabilities.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    for (id, project, profile) in [
        ("wrong-project", "other", "isolated"),
        ("wrong-profile", "pika", "other"),
        ("work", "pika", "isolated"),
        ("work2", "pika", "isolated"),
    ] {
        let job = json!({"id":id,"project":project,"profile":profile,"input":{"revision":"abc"},"max_attempts":3});
        call(
            &service,
            "POST",
            "/v1/jobs",
            DEVICE,
            job.clone(),
            StatusCode::UNAUTHORIZED,
        )
        .await;
        call(
            &service,
            "POST",
            "/v1/jobs",
            ADMIN,
            job.clone(),
            StatusCode::CREATED,
        )
        .await;
        call(&service, "POST", "/v1/jobs", ADMIN, job, StatusCode::OK).await;
    }
    drop(service);
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let assignment = call(
        &service,
        "POST",
        claim,
        DEVICE,
        capabilities.clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(assignment["job"]["id"], "work");
    assert_eq!(assignment["lease_for_ms"], 30_000);
    let key = assignment["key"].clone();
    let second_worker = json!({"worker":"two","profiles":["isolated"],"capacity":3});
    call(
        &service,
        "POST",
        claim,
        DEVICE,
        second_worker.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/devices/device-a/renew",
        DEVICE,
        key.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let report = json!({"key":key,"result":{"state":"succeeded","output":{"patch":"digest:abc"}}});
    call(
        &service,
        "POST",
        "/v1/devices/device-b/complete",
        DEVICE,
        report.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/devices/device-a/complete",
        DEVICE,
        report.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/devices/device-a/complete",
        DEVICE,
        report,
        StatusCode::NO_CONTENT,
    )
    .await;
    let result = call(
        &service,
        "GET",
        "/v1/jobs/work",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(result["state"], "succeeded");
    assert_eq!(result["attempts"][0]["output"]["patch"], "digest:abc");
    let events = call(
        &service,
        "GET",
        "/v1/jobs/work/events",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(events.as_array().unwrap().len(), 3);
    let cursor = events[1]["cursor"].as_i64().unwrap();
    let replay = call(
        &service,
        "GET",
        &format!("/v1/jobs/work/events?after={cursor}"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(replay, json!([events[2]]));
    let second = call(
        &service,
        "POST",
        claim,
        DEVICE,
        second_worker,
        StatusCode::OK,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/jobs/work2/cancel",
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/devices/device-a/renew",
        DEVICE,
        second["key"].clone(),
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/jobs",
        ADMIN,
        json!({"id":"work3","project":"pika","profile":"isolated","input":{},"max_attempts":3}),
        StatusCode::CREATED,
    )
    .await;
    let revoked_attempt = call(
        &service,
        "POST",
        claim,
        DEVICE,
        capabilities.clone(),
        StatusCode::OK,
    )
    .await;
    call(
        &service,
        "DELETE",
        register,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "DELETE",
        register,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        claim,
        DEVICE,
        capabilities.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/devices/device-a/complete",
        DEVICE,
        json!({"key":revoked_attempt["key"],"result":{"state":"failed","output":{}}}),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "PUT",
        register,
        ADMIN,
        grant,
        StatusCode::CONFLICT,
    )
    .await;
    call(&service, "PUT", register, ADMIN,
        json!({"enrollment_token":REPLACEMENT,"projects":["pika"],"profiles":["isolated"],"capacity":1}), StatusCode::CREATED).await;
    call(
        &service,
        "POST",
        enroll,
        REPLACEMENT,
        identity,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "POST",
        enroll,
        REPLACEMENT,
        json!({"credential":OTHER}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &service,
        "POST",
        claim,
        DEVICE,
        capabilities.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/devices/device-a/complete",
        OTHER,
        json!({"key":revoked_attempt["key"],"result":{"state":"failed","output":{}}}),
        StatusCode::CONFLICT,
    )
    .await;
    let reassigned = call(&service, "POST", claim, OTHER, capabilities, StatusCode::OK).await;
    assert_eq!(reassigned["job"]["id"], "work3");
    assert_eq!(reassigned["key"]["generation"], 2);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn configured_review_swarm_preserves_order_and_capacity_across_restart() {
    use base64::{Engine, engine::general_purpose::STANDARD};

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let config = r#"
[workflows.review]
coordinator = "orchestrator"
workers = [{ slot = "tests", agent = "tests" }, { slot = "correctness", agent = "correctness" }]
concurrency = 1
aggregation = "review-findings"
projects = ["swarm-project"]
"#;
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_review_swarm(config)
        .unwrap();
    let app = service.router();
    let project = "/v1/projects/swarm-project";
    let review = "/v1/reviews/configured-swarm";
    let claim = "/v1/devices/swarm-device/claim";
    let complete = "/v1/devices/swarm-device/complete";
    let enrollment = "61".repeat(32);
    let credential = "62".repeat(32);
    let revision = "c".repeat(40);
    let request = json!({"id":"configured-swarm","project":"swarm-project","revision":revision,
        "patch":"diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-previous\n+example\n",
        "prompt":"Review the revision."});
    let worker = |profile| json!({"worker":profile,"profiles":[profile],"capacity":2});
    let artifact = |assignment: &Value| -> Value {
        let content = &assignment["job"]["input"]["artifact"]["content_base64"];
        serde_json::from_slice(&STANDARD.decode(content.as_str().unwrap()).unwrap()).unwrap()
    };
    let output = |assignment: &Value, mut outcome: Value| {
        outcome["revision"] = json!(revision);
        outcome["artifactSha256"] = assignment["job"]["input"]["artifact"]["sha256"].clone();
        outcome["sessionId"] = json!("swarm-pi-session");
        outcome["span"] =
            json!({"spanId":"3333333333333333","traceId":artifact(assignment)["traceId"]});
        json!({"key":assignment["key"],"result":{"state":"succeeded","output":outcome}})
    };

    call(
        &app,
        "PUT",
        project,
        ADMIN,
        json!({"name":"Swarm"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{project}/budget"),
        ADMIN,
        json!({"limitNanoUsd":0}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/admin/devices/swarm-device",
        ADMIN,
        json!({"enrollment_token":enrollment,"projects":["swarm-project"],
            "profiles":["orchestrator","correctness","tests"],"capacity":2}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/devices/swarm-device/enroll",
        &enrollment,
        json!({"credential":credential}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let mut denied = request.clone();
    denied["id"] = json!("configured-swarm-denied");
    denied["project"] = json!("swarm-outside");
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        denied,
        StatusCode::FORBIDDEN,
    )
    .await;
    let valid_plan = json!({"type":"swarm","workflow":"review","workers":[
        review_brief("correctness", "Check correctness."),
        review_brief("tests", "Check tests.")
    ]});
    let mut wrong_workflow = valid_plan.clone();
    wrong_workflow["workflow"] = json!("other");
    let mut duplicate_slot = valid_plan.clone();
    duplicate_slot["workers"][1]["slot"] = json!("correctness");
    let mut invalid_scope = valid_plan.clone();
    invalid_scope["workers"][1]["scope"] = json!("   ");
    let mut missing_verification = valid_plan.clone();
    missing_verification["workers"][1]
        .as_object_mut()
        .unwrap()
        .remove("verification");
    let mut invalid_evidence = valid_plan.clone();
    invalid_evidence["workers"][1]["evidence"] = json!("   ");
    let mut oversized_brief = valid_plan.clone();
    oversized_brief["workers"][1]["verification"] = json!("한".repeat(1334));
    let mut project_override = valid_plan.clone();
    project_override["project"] = json!("swarm-outside");
    for (index, actions) in [
        json!([wrong_workflow]),
        json!([duplicate_slot]),
        json!([invalid_scope]),
        json!([missing_verification]),
        json!([invalid_evidence]),
        json!([oversized_brief]),
        json!([project_override]),
        json!([valid_plan.clone(), {"type":"wait"}]),
        json!([
            {"type":"delegate","profile":"correctness","scope":"Check correctness."},
            {"type":"delegate","profile":"tests","scope":"Check tests."},
            {"type":"wait"}
        ]),
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("bad-swarm-plan-{index}");
        let mut invalid = request.clone();
        invalid["id"] = json!(id);
        call(
            &app,
            "POST",
            "/v1/reviews",
            ADMIN,
            invalid,
            StatusCode::CREATED,
        )
        .await;
        service.advance_reviews().await.unwrap();
        let assignment = call(
            &app,
            "POST",
            claim,
            &credential,
            worker("orchestrator"),
            StatusCode::OK,
        )
        .await;
        assert_eq!(artifact(&assignment)["workflow"], "review");
        call(
            &app,
            "POST",
            complete,
            &credential,
            output(&assignment, json!({"actions":actions})),
            StatusCode::NO_CONTENT,
        )
        .await;
        service.advance_reviews().await.unwrap();
        let status = call(
            &app,
            "GET",
            &format!("/v1/reviews/{id}"),
            ADMIN,
            Value::Null,
            StatusCode::OK,
        )
        .await;
        assert_eq!(status["phase"], "failed");
        assert_eq!(status["stages"].as_object().unwrap().len(), 1);
    }
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        request.clone(),
        StatusCode::CREATED,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let plan = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(artifact(&plan)["workflow"], "review");
    assert_eq!(artifact(&plan)["structuredBriefs"], true);
    let swarm_span = "4444444444444444";
    call(
        &app,
        "POST",
        complete,
        &credential,
        output(
            &plan,
            json!({"actions":[valid_plan],"toolEvents":[
                {"name":"swarm","request":{"truncated":true},"ok":true,
                 "span":{"traceId":artifact(&plan)["traceId"],"parentSpanId":"3333333333333333","spanId":swarm_span}}
            ]}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    call(
        &app,
        "POST",
        claim,
        &credential,
        worker("correctness"),
        StatusCode::NO_CONTENT,
    )
    .await;
    let first = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("tests"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        artifact(&first)["prompt"],
        "Review the revision.\n\nCheck tests.\n\nEvidence to return: Return the tests evidence.\nVerification procedure: Check the tests evidence against the patch."
    );
    assert_eq!(artifact(&first)["parentSpanId"], swarm_span);
    call(
        &app,
        "POST",
        complete,
        &credential,
        json!({"key":first["key"],"result":{"state":"blocked","output":{
            "reason":"model_budget_exceeded","requiredNanoUsd":"1"}}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    drop(app);
    drop(service);

    let updated_config = config
        .replace("concurrency = 1", "concurrency = 2")
        .replace(
            "projects = [\"swarm-project\"]",
            "projects = [\"swarm-outside\"]",
        );
    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_review_swarm(&updated_config)
        .unwrap();
    let app = restarted.router();
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        request.clone(),
        StatusCode::OK,
    )
    .await;
    let mut conflicting = request.clone();
    conflicting["prompt"] = json!("Different review.");
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        conflicting,
        StatusCode::CONFLICT,
    )
    .await;
    let mut new_request = request;
    new_request["id"] = json!("configured-swarm-new");
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        new_request.clone(),
        StatusCode::FORBIDDEN,
    )
    .await;
    new_request["project"] = json!("swarm-outside");
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        new_request,
        StatusCode::CREATED,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    call(
        &app,
        "POST",
        claim,
        &credential,
        worker("correctness"),
        StatusCode::NO_CONTENT,
    )
    .await;
    let held = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(
        held["stageOrder"],
        json!(["plan", "tests", "correctness", "synthesis"])
    );
    assert_eq!(held["stages"]["tests"]["state"], "blocked");
    assert!(held["stages"].get("correctness").is_none());

    call(
        &app,
        "PUT",
        &format!("{project}/budget"),
        ADMIN,
        json!({"limitNanoUsd":1}),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let resumed = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("tests"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(resumed["job"], first["job"]);
    assert_eq!(resumed["key"]["generation"], 2);
    call(
        &app,
        "POST",
        claim,
        &credential,
        worker("correctness"),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(&app, "POST", complete, &credential,
        json!({"key":resumed["key"],"result":{"state":"failed","output":{"reason":"runner_failed"}}}),
        StatusCode::NO_CONTENT).await;
    restarted.advance_reviews().await.unwrap();
    let second = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("correctness"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        artifact(&second)["prompt"],
        "Review the revision.\n\nCheck correctness.\n\nEvidence to return: Return the correctness evidence.\nVerification procedure: Check the correctness evidence against the patch."
    );
    assert_eq!(artifact(&second)["parentSpanId"], swarm_span);
    let finding = json!({"file":"a","line":1,"evidence":"example","message":"Check failure.","severity":"warning"});
    call(
        &app,
        "POST",
        complete,
        &credential,
        output(
            &second,
            json!({"report":{"profile":"correctness","evidence":[],"findings":[finding.clone()]}}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let synthesis = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(artifact(&synthesis)["failedProfiles"], json!(["tests"]));
    call(
        &app,
        "POST",
        complete,
        &credential,
        output(
            &synthesis,
            json!({"actions":[{"type":"finalize","findings":[finding.clone()]}]}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let finished = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(finished["phase"], "partial");
    assert_eq!(finished["findings"], json!([finding]));
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn review_recovers_and_synthesizes_a_partial_result() {
    use base64::Engine;
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let revision = "a".repeat(40);
    let request = json!({"id":"recover-review","project":"pika","revision":revision,"patch":"diff --git a/a b/a\nnew file mode 100644\nindex 0000000..e69de29\n","prompt":"Check the patch."});
    let review = "/v1/reviews/recover-review";
    let post = "POST";
    let trace = "0123456789abcdef0123456789abcdef";
    for (trace, expected) in [
        (trace, StatusCode::CREATED),
        ("fedcba9876543210fedcba9876543210", StatusCode::OK),
    ] {
        let submission = Request::builder()
            .method(post)
            .uri("/v1/reviews")
            .header("authorization", format!("Bearer {ADMIN}"))
            .header("content-type", "application/json")
            .header("traceparent", format!("00-{trace}-1122334455667788-01"))
            .body(Body::from(request.to_string()))
            .unwrap();
        assert_eq!(
            app.clone().oneshot(submission).await.unwrap().status(),
            expected
        );
    }
    let before_migration = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query(
        "UPDATE pika_review_workflows SET swarm_schedule = swarm_schedule - 'plan_protocol'
         WHERE id = 'recover-review'",
    )
    .execute(&before_migration)
    .await
    .unwrap();
    call(&app, "PUT", "/v1/admin/devices/review-device", ADMIN,
        json!({"enrollment_token":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
               "projects":["pika"],"profiles":["orchestrator","correctness","tests"],"capacity":2}), StatusCode::CREATED).await;
    call(
        &app,
        post,
        "/v1/devices/review-device/enroll",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        json!({"credential":"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let token = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
    let claim = "/v1/devices/review-device/claim";
    let complete = "/v1/devices/review-device/complete";
    let request_worker =
        |profile: &str| json!({"worker":profile,"profiles":[profile],"capacity":2});
    let request_of = |job: &Value| -> Value {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(
                job["job"]["input"]["artifact"]["content_base64"]
                    .as_str()
                    .unwrap(),
            )
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    };
    let output = |job: &Value, mut result: Value| {
        result["revision"] = json!(revision);
        result["artifactSha256"] = job["job"]["input"]["artifact"]["sha256"].clone();
        result["sessionId"] = json!("pi-session");
        result["span"] = json!({"spanId":"1111111111111111","traceId":request_of(job)["traceId"]});
        json!({"key":job["key"],"result":{"state":"succeeded","output":result}})
    };
    service.advance_reviews().await.unwrap();
    let plan = call(
        &app,
        post,
        claim,
        token,
        request_worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(request_of(&plan)["phase"], "plan");
    assert!(request_of(&plan).get("workflow").is_none());
    assert_eq!(request_of(&plan)["traceId"], trace);
    let parent = request_of(&plan);
    assert_eq!(
        parent["traceparent"],
        format!("00-{trace}-{}-01", parent["parentSpanId"].as_str().unwrap())
    );
    let actions = json!([
        {"type":"delegate","profile":"correctness","scope":"Check behavior."},
        {"type":"delegate","profile":"tests","scope":"Check coverage."},
        {"type":"wait"}
    ]);
    call(
        &app,
        post,
        complete,
        token,
        output(&plan, json!({"actions":actions})),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let correctness = call(
        &app,
        post,
        claim,
        token,
        request_worker("correctness"),
        StatusCode::OK,
    )
    .await;
    let tests = call(
        &app,
        post,
        claim,
        token,
        request_worker("tests"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        request_of(&correctness)["prompt"],
        "Check the patch.\n\nCheck behavior."
    );
    assert_eq!(request_of(&correctness)["parentSpanId"], "1111111111111111");
    let finding = json!({"file":"a","line":1,"evidence":"example","message":"Check the error.","severity":"warning"});
    call(
        &app,
        post,
        complete,
        token,
        output(
            &correctness,
            json!({"report":{"profile":"correctness","evidence":[],"findings":[finding.clone()]}}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    sqlx::query(
        "UPDATE pika_review_workflows SET swarm_schedule = NULL WHERE id = 'recover-review'",
    )
    .execute(&before_migration)
    .await
    .unwrap();
    before_migration.close().await;
    drop(app);
    drop(service);
    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = restarted.router();
    restarted.advance_reviews().await.unwrap();
    call(
        &app,
        post,
        claim,
        token,
        request_worker("correctness"),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        post,
        complete,
        token,
        json!({"key":tests["key"],"result":{"state":"failed","output":{"reason":"runner_failed"}}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let synthesis = call(
        &app,
        post,
        claim,
        token,
        request_worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(request_of(&synthesis)["phase"], "synthesize");
    assert_eq!(request_of(&synthesis)["failedProfiles"], json!(["tests"]));
    assert_eq!(
        request_of(&synthesis)["reports"][0]["profile"],
        "correctness"
    );
    call(
        &app,
        post,
        complete,
        token,
        output(
            &synthesis,
            json!({"actions":[{"type":"finalize","findings":[finding]}]}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let status = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(status["phase"], "partial");
    assert_eq!(status["traceId"], trace);
    assert_eq!(status["stages"]["correctness"]["state"], "succeeded");
    assert_eq!(status["stages"]["tests"]["state"], "failed");
    assert_eq!(status["findings"][0], finding);
    assert!(status["cancellationCleanup"].is_null());
    call(
        &app,
        post,
        claim,
        token,
        request_worker("orchestrator"),
        StatusCode::NO_CONTENT,
    )
    .await;

    let cancel = json!({"id":"cancel-review","project":"pika","revision":revision,"patch":"diff --git a/b b/b\nnew file mode 100644\nindex 0000000..e69de29\n","prompt":"Cancel this."});
    call(
        &app,
        post,
        "/v1/reviews",
        ADMIN,
        cancel,
        StatusCode::CREATED,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let active = call(
        &app,
        post,
        claim,
        token,
        request_worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    let cleanup_endpoint = "/v1/devices/review-device/cleanup";
    call(
        &app,
        post,
        cleanup_endpoint,
        OTHER,
        active["key"].clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        post,
        cleanup_endpoint,
        token,
        active["key"].clone(),
        StatusCode::CONFLICT,
    )
    .await;
    for finished in [&synthesis, &tests] {
        call(
            &app,
            post,
            cleanup_endpoint,
            token,
            finished["key"].clone(),
            StatusCode::GONE,
        )
        .await;
    }
    call(
        &app,
        post,
        "/v1/reviews/cancel-review/cancel",
        ADMIN,
        Value::Null,
        StatusCode::ACCEPTED,
    )
    .await;
    call(
        &app,
        post,
        "/v1/devices/review-device/renew",
        token,
        active["key"].clone(),
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        post,
        complete,
        token,
        output(&active, json!({"actions":actions})),
        StatusCode::CONFLICT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let status = call(
        &app,
        "GET",
        "/v1/reviews/cancel-review",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(status["phase"], "cancelling");
    assert_eq!(
        status["stages"]["plan"]["attempts"][0]["state"],
        "cancelled"
    );
    assert_eq!(status["cancellationCleanup"], Value::Null);

    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = restarted.router();
    call(
        &app,
        post,
        "/v1/reviews/cancel-review/cancel",
        ADMIN,
        Value::Null,
        StatusCode::ACCEPTED,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let status = call(
        &app,
        "GET",
        "/v1/reviews/cancel-review",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(status["phase"], "cancelling");
    for (field, value) in [
        ("worker", json!("wrong-worker")),
        ("device", json!("wrong-device")),
        ("job", json!("missing")),
    ] {
        let mut wrong_key = active["key"].clone();
        wrong_key[field] = value;
        call(
            &app,
            post,
            cleanup_endpoint,
            token,
            wrong_key,
            StatusCode::GONE,
        )
        .await;
    }
    for _ in 0..2 {
        call(
            &app,
            post,
            cleanup_endpoint,
            token,
            active["key"].clone(),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    restarted.advance_reviews().await.unwrap();
    let status = call(
        &app,
        "GET",
        "/v1/reviews/cancel-review",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(status["phase"], "cancelled");
    assert_eq!(status["cancellationCleanup"], "confirmed");
    assert!(status["stages"]["plan"]["attempts"][0]["cleanup_confirmed_at_ms"].is_i64());

    let short_lease = Central::connect(&url, ADMIN, Duration::from_millis(1))
        .await
        .unwrap();
    let app = short_lease.router();
    for (id, expired, cleanup) in [
        ("cancel-queued-review", false, "not_required"),
        ("cancel-expired-review", true, "confirmed"),
    ] {
        call(
            &app,
            post,
            "/v1/reviews",
            ADMIN,
            json!({"id":id,"project":"pika","revision":revision,"patch":"diff --git a/b b/b\nnew file mode 100644\nindex 0000000..e69de29\n","prompt":"Cancel this."}),
            StatusCode::CREATED,
        )
        .await;
        short_lease.advance_reviews().await.unwrap();
        if expired {
            let assignment = call(
                &app,
                post,
                claim,
                token,
                request_worker("orchestrator"),
                StatusCode::OK,
            )
            .await;
            tokio::time::sleep(Duration::from_millis(2)).await;
            call(
                &app,
                post,
                cleanup_endpoint,
                token,
                assignment["key"].clone(),
                StatusCode::CONFLICT,
            )
            .await;
            short_lease.reap_expired().await.unwrap();
            call(
                &app,
                post,
                cleanup_endpoint,
                token,
                assignment["key"].clone(),
                StatusCode::NO_CONTENT,
            )
            .await;
        }
        let review = format!("/v1/reviews/{id}");
        call(
            &app,
            post,
            &format!("{review}/cancel"),
            ADMIN,
            Value::Null,
            StatusCode::ACCEPTED,
        )
        .await;
        short_lease.advance_reviews().await.unwrap();
        let status = call(&app, "GET", &review, ADMIN, Value::Null, StatusCode::OK).await;
        assert_eq!(status["phase"], "cancelled");
        assert_eq!(status["stages"]["plan"]["state"], "cancelled");
        let attempts = &status["stages"]["plan"]["attempts"];
        if expired {
            assert_eq!(attempts[0]["state"], "expired");
        } else {
            assert_eq!(attempts, &json!([]));
        }
        assert_eq!(status["cancellationCleanup"], cleanup);
    }

    let review = "/v1/reviews/cancel-disconnected-review";
    call(&app, post, "/v1/reviews", ADMIN,
        json!({"id":"cancel-disconnected-review","project":"pika","revision":revision,"patch":"diff --git a/b b/b\nnew file mode 100644\nindex 0000000..e69de29\n","prompt":"Cancel this."}), StatusCode::CREATED).await;
    short_lease.advance_reviews().await.unwrap();
    let disconnected = call(
        &app,
        post,
        claim,
        token,
        request_worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    call(
        &app,
        post,
        &format!("{review}/cancel"),
        ADMIN,
        Value::Null,
        StatusCode::ACCEPTED,
    )
    .await;
    short_lease.advance_reviews().await.unwrap();
    let waiting = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(waiting["phase"], "cancelling");
    tokio::time::sleep(Duration::from_millis(2_010)).await;
    short_lease.advance_reviews().await.unwrap();
    let unconfirmed = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(unconfirmed["phase"], "cancelled");
    assert_eq!(unconfirmed["cancellationCleanup"], "unconfirmed");
    call(
        &app,
        post,
        cleanup_endpoint,
        token,
        disconnected["key"].clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let confirmed = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(confirmed["phase"], "cancelled");
    assert_eq!(confirmed["cancellationCleanup"], "confirmed");
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn central_issues_preserve_criteria_discussion_and_project_scope() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let project = "/v1/projects/team-a";
    let issue = "/v1/projects/team-a/issues/save-errors";
    let original = json!({"title":"Handle save errors","description":"Save can fail.","criteria":"Show the original error."});
    call(
        &service,
        "PUT",
        issue,
        ADMIN,
        original.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    for (path, name) in [(project, "Team A"), ("/v1/projects/team-b", "Team B")] {
        let payload = json!({"name":name});
        call(
            &service,
            "PUT",
            path,
            OTHER,
            payload.clone(),
            StatusCode::UNAUTHORIZED,
        )
        .await;
        call(
            &service,
            "PUT",
            path,
            ADMIN,
            payload.clone(),
            StatusCode::CREATED,
        )
        .await;
        call(&service, "PUT", path, ADMIN, payload, StatusCode::OK).await;
    }
    let projects = call(
        &service,
        "GET",
        "/v1/projects?after=team-a",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(projects[0]["id"], "team-b");
    let created = call(
        &service,
        "PUT",
        issue,
        ADMIN,
        original.clone(),
        StatusCode::CREATED,
    )
    .await;
    assert_eq!(created["version"], 1);
    call(
        &service,
        "PUT",
        issue,
        ADMIN,
        original.clone(),
        StatusCode::OK,
    )
    .await;
    let changed = json!({"version":1,"title":"Handle save errors","description":"Save can fail.","criteria":"Show the original error and keep the form."});
    let updated = call(
        &service,
        "PATCH",
        issue,
        ADMIN,
        changed.clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(updated["version"], 2);
    call(
        &service,
        "PATCH",
        issue,
        ADMIN,
        changed,
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &service,
        "PUT",
        issue,
        ADMIN,
        original.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    let other = "/v1/projects/team-b/issues/save-errors";
    call(&service, "PUT", other, ADMIN, original, StatusCode::CREATED).await;
    let notes = &format!("{issue}/comments");
    let first = call(
        &service,
        "POST",
        notes,
        ADMIN,
        json!({"id":"note-1","body":"The form should remain editable."}),
        StatusCode::CREATED,
    )
    .await;
    assert_eq!(
        call(
            &service,
            "POST",
            notes,
            ADMIN,
            json!({"id":"note-1","body":"The form should remain editable."}),
            StatusCode::OK
        )
        .await,
        first
    );
    call(
        &service,
        "POST",
        notes,
        ADMIN,
        json!({"id":"note-1","body":"Different text"}),
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &service,
        "POST",
        notes,
        ADMIN,
        json!({"id":"note-2","body":"Agreed."}),
        StatusCode::CREATED,
    )
    .await;
    let review = |id: &str, project: &str, issue: &str| {
        json!({
            "id":id,"project":project,"issueId":issue,"revision":"a".repeat(40),"patch":"diff --git a/change b/change\nnew file mode 100644\nindex 0000000..e69de29\n","prompt":"Review the change.",
        })
    };
    call(
        &service,
        "POST",
        "/v1/reviews",
        ADMIN,
        review("unknown-issue", "team-a", "missing"),
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/reviews",
        ADMIN,
        review("first-issue-review", "team-a", "save-errors"),
        StatusCode::CREATED,
    )
    .await;
    call(
        &service,
        "POST",
        "/v1/reviews",
        ADMIN,
        review("second-issue-review", "team-a", "save-errors"),
        StatusCode::CREATED,
    )
    .await;
    drop(service);
    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let state = call(&restarted, "GET", issue, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(
        state["criteria"],
        "Show the original error and keep the form."
    );
    assert_eq!(state["reviews"].as_array().unwrap().len(), 2);
    let state = call(&restarted, "GET", other, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(state["reviews"], json!([]));
    let comments = call(
        &restarted,
        "GET",
        &format!("{notes}?after={}", first["cursor"]),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(comments.as_array().unwrap().len(), 1);
    assert_eq!(comments[0]["id"], "note-2");
    let issues = call(
        &restarted,
        "GET",
        "/v1/projects/team-a/issues",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(issues[0]["version"], 2);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn issue_activity_combines_durable_events_and_keeps_pagination_scoped() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let db = sqlx::PgPool::connect(&url).await.unwrap();
    let project = "/v1/projects/activity";
    let issue = format!("{project}/issues/main-issue");
    let sibling = format!("{project}/issues/sibling");
    let activity = format!("{issue}/activity");
    call(
        &app,
        "PUT",
        project,
        ADMIN,
        json!({"name":"Activity"}),
        StatusCode::CREATED,
    )
    .await;
    let draft = json!({"title":"Follow the work","description":"Initial context","criteria":""});
    for path in [&issue, &sibling] {
        call(&app, "PUT", path, ADMIN, draft.clone(), StatusCode::CREATED).await;
    }
    let edit = json!({"version":1,"title":"Follow the work","description":"New context","criteria":"",
                      "status":"in_progress","priority":"high"});
    call(&app, "PATCH", &issue, ADMIN, edit.clone(), StatusCode::OK).await;
    call(
        &app,
        "PATCH",
        &issue,
        ADMIN,
        edit.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    let mut unchanged = edit;
    unchanged["version"] = json!(2);
    call(&app, "PATCH", &issue, ADMIN, unchanged, StatusCode::OK).await;
    call(
        &app,
        "POST",
        &format!("{issue}/comments"),
        ADMIN,
        json!({"id":"note","body":"Keep the initial scope."}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "POST",
        &format!("{sibling}/comments"),
        ADMIN,
        json!({"id":"elsewhere","body":"Sibling discussion"}),
        StatusCode::CREATED,
    )
    .await;
    call(&app, "POST", "/v1/tasks", ADMIN, json!({
        "requestId":"activity-review","project":"activity","issueId":"main-issue","outcome":"Check the scope",
        "review":{"revision":"a".repeat(40),"patch":"diff --git a/a b/a\nnew file mode 100644\nindex 0000000..e69de29\n"}
    }), StatusCode::ACCEPTED).await;
    sqlx::query(
        "INSERT INTO pika_implementation_tasks(id, project, issue_id, executor_id, request, local_request, trace_id)
         VALUES ('impl-activity','activity','main-issue','fixture','{\"outcome\":\"Build the activity view\"}','{}',repeat('a',32))",
    ).execute(&db).await.unwrap();
    sqlx::query(
        "INSERT INTO pika_implementation_task_events(task_id,event)
         VALUES ('impl-activity','{\"phase\":\"delegated\",\"state\":\"running\",\"error\":\"internal details\"}')",
    ).execute(&db).await.unwrap();
    let page = call(&app, "GET", &activity, ADMIN, Value::Null, StatusCode::OK).await;
    let events = page["events"].as_array().unwrap();
    assert_eq!(
        events
            .iter()
            .map(|item| item["kind"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["implementation", "review", "comment", "edited", "created"]
    );
    assert_eq!(events[0]["taskId"], "impl-activity");
    assert!(events[0].get("error").is_none());
    assert_eq!(events[1]["taskId"], "task-activity-review");
    assert_eq!(
        events[3]["changes"],
        json!({"status":{"from":"backlog","to":"in_progress"},
        "priority":{"from":"none","to":"high"},"description":true})
    );

    sqlx::query(
        "INSERT INTO pika_issue_assignment_events (project_id, issue_id, assigned, assignee_name, actor)
         VALUES ('activity', 'sibling', true, 'Sam', '{\"kind\":\"account\",\"name\":\"Robin\",\"accountKey\":\"private\"}')",
    )
    .execute(&db)
    .await
    .unwrap();
    let another_project = "/v1/projects/activity-outside";
    call(&app, "PUT", another_project, ADMIN, json!({"name":"Outside"}), StatusCode::CREATED).await;
    call(&app, "PUT", &format!("{another_project}/issues/sibling"), ADMIN, draft, StatusCode::CREATED).await;
    let project_activity = format!("{project}/activity");
    let aggregate = call(&app, "GET", &project_activity, ADMIN, Value::Null, StatusCode::OK).await;
    let aggregate = aggregate["events"].as_array().unwrap();
    assert_eq!(aggregate[0]["kind"], "assignment");
    assert_eq!(aggregate[0]["author"], json!({"kind":"account","name":"Robin"}));
    assert_eq!(aggregate[0]["assigneeName"], "Sam");
    assert_eq!(aggregate[1]["id"], events[0]["id"]);
    assert_eq!(aggregate[2]["id"], events[1]["id"]);
    assert_eq!(aggregate[3]["issueId"], "sibling");
    assert_eq!(aggregate[3]["excerpt"], "Sibling discussion");
    assert_eq!(aggregate[4]["id"], events[2]["id"]);
    assert_eq!(aggregate[4]["issueId"], "main-issue");
    assert_eq!(aggregate[5]["changes"], events[3]["changes"]);
    assert_eq!(aggregate.iter().filter(|event| event["kind"] == "created").count(), 2);

    sqlx::query(
        "INSERT INTO pika_issue_comments(project_id,issue_id,id,body,created_at)
         SELECT 'activity','main-issue','more-'||n,'Additional comment '||n, clock_timestamp()
         FROM generate_series(1, 33) n",
    )
    .execute(&db)
    .await
    .unwrap();
    let first = call(
        &app,
        "GET",
        &format!("{activity}?kind=comment"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(first["events"].as_array().unwrap().len(), 30);
    let next = first["nextCursor"].as_str().unwrap();
    let rest = call(
        &app,
        "GET",
        &format!("{activity}?kind=comment&before={next}"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(rest["events"].as_array().unwrap().len(), 4);
    assert!(rest["nextCursor"].is_null());
    assert_eq!(rest["events"][3]["body"], "Keep the initial scope.");
    let first_project = call(
        &app, "GET", &format!("{project_activity}?kind=comment"), ADMIN, Value::Null, StatusCode::OK,
    ).await;
    assert_eq!(first_project["events"].as_array().unwrap().len(), 30);
    let project_cursor = first_project["nextCursor"].as_str().unwrap();
    let rest_project = call(
        &app, "GET", &format!("{project_activity}?kind=comment&before={project_cursor}"), ADMIN, Value::Null, StatusCode::OK,
    ).await;
    assert_eq!(rest_project["events"].as_array().unwrap().len(), 5);
    assert_eq!(rest_project["events"][3]["issueId"], "sibling");
    assert_eq!(rest_project["events"][4]["id"], events[2]["id"]);
    assert!(rest_project["nextCursor"].is_null());
    call(
        &app, "GET", &format!("{another_project}/activity?before={project_cursor}"), ADMIN, Value::Null, StatusCode::NOT_FOUND,
    ).await;
    let old_comment = rest["events"][3]["id"].as_str().unwrap();
    let shared = call(&app, "GET", &format!("{activity}?kind=comment&at={old_comment}"),
        ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(shared["events"], json!([rest["events"][3]]));
    let work = call(&app, "GET", &format!("{activity}?kind=work"),
        ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(work["events"], json!([events[0], events[1]]));
    sqlx::query(
        "INSERT INTO pika_implementation_task_events(task_id,event) VALUES
         ('impl-activity','{\"phase\":\"delegated\",\"state\":\"running\",\"kind\":\"implementation_tool\"}'),
         ('impl-activity','{\"phase\":\"delegated\",\"state\":\"running\",\"kind\":\"review_progress\"}'),
         ('impl-activity','{\"phase\":\"waiting\",\"state\":\"waiting\",\"kind\":\"answer_accepted\",\"questionId\":\"private-question\"}')",
    ).execute(&db).await.unwrap();
    let project_work = call(
        &app, "GET", &format!("{project_activity}?kind=work"), ADMIN, Value::Null, StatusCode::OK,
    ).await;
    let project_work = project_work["events"].as_array().unwrap();
    assert_eq!(project_work.len(), 3);
    assert_eq!(project_work[0]["action"], "answer_accepted");
    assert_eq!(project_work[1]["id"], events[0]["id"]);
    assert_eq!(project_work[2]["id"], events[1]["id"]);
    assert!(project_work.iter().all(|event| event.get("error").is_none() && event.get("questionId").is_none()));
    for (path, status) in [
        (format!("{sibling}/activity?at={old_comment}"), StatusCode::NOT_FOUND),
        (format!("{activity}?kind=work&at={old_comment}"), StatusCode::NOT_FOUND),
        (format!("{activity}?before={next}&at={old_comment}"), StatusCode::BAD_REQUEST),
    ] {
        call(&app, "GET", &path, ADMIN, Value::Null, status).await;
    }
    call(
        &app,
        "GET",
        &format!("{sibling}/activity?before={next}"),
        ADMIN,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "GET",
        &activity,
        DEVICE,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn workspace_issue_triage_persists_and_filters_before_pagination() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let project = "/v1/projects/triage";
    let issues = format!("{project}/issues");
    let issue = format!("{issues}/z-payment");
    call(
        &app,
        "PUT",
        project,
        ADMIN,
        json!({"name":"Triage"}),
        StatusCode::CREATED,
    )
    .await;
    let mut draft =
        json!({"title":"Payment provider", "description":"Handle a 100% refund", "criteria":""});
    let created = call(
        &app,
        "PUT",
        &issue,
        ADMIN,
        draft.clone(),
        StatusCode::CREATED,
    )
    .await;
    assert_eq!(created["status"], "backlog");
    assert_eq!(created["priority"], "none");
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query("INSERT INTO pika_issues (project_id, id, title, description, criteria)
        SELECT 'triage', 'a-' || i, 'Unrelated issue', 'Another refund', '' FROM generate_series(0, 120) i")
        .execute(&pool).await.unwrap();
    draft["version"] = json!(1);
    draft["status"] = json!("in_progress");
    draft["priority"] = json!("urgent");
    let updated = call(&app, "PATCH", &issue, ADMIN, draft.clone(), StatusCode::OK).await;
    assert_eq!(updated["status"], "in_progress");
    assert_eq!(updated["priority"], "urgent");
    call(&app, "PATCH", &issue, ADMIN, draft, StatusCode::CONFLICT).await;
    call(&app, "PATCH", &issue, ADMIN,
        json!({"version":2,"title":"Payment provider","description":"Handle a 100% refund","criteria":""}), StatusCode::OK).await;
    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let filtered = call(
        &restarted,
        "GET",
        &format!("{issues}?q=REFUND&status=in_progress&priority=urgent"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(filtered.as_array().unwrap().len(), 1);
    assert_eq!(filtered[0]["id"], "z-payment");
    let blockers = "/v1/projects/triage-dependencies";
    call(
        &restarted,
        "PUT",
        blockers,
        ADMIN,
        json!({"name":"Dependencies"}),
        StatusCode::CREATED,
    )
    .await;
    for id in ["configure", "verify"] {
        let uri = format!("{blockers}/issues/{id}");
        call(
            &restarted,
            "PUT",
            &uri,
            ADMIN,
            json!({"title":id,"description":"Prepare payments","criteria":"","status":"todo"}),
            StatusCode::CREATED,
        )
        .await;
        call(
            &restarted,
            "PUT",
            &format!("{issue}/relations/blocked_by/triage-dependencies/{id}"),
            ADMIN,
            Value::Null,
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    let blocked_path = format!("{issues}?blocked=true");
    let blocked = call(
        &restarted,
        "GET",
        &blocked_path,
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(blocked.as_array().unwrap().len(), 1);
    assert_eq!(blocked[0]["id"], "z-payment");
    assert_eq!(blocked[0]["openBlockerCount"], 2);

    for (id, status, count) in [("configure", "done", 1), ("verify", "canceled", 0)] {
        call(&restarted, "PATCH", &format!("{blockers}/issues/{id}"), ADMIN,
            json!({"version":1,"title":id,"description":"Prepare payments","criteria":"","status":status}), StatusCode::OK).await;
        if count == 0 {
            assert_eq!(
                call(
                    &restarted,
                    "GET",
                    &blocked_path,
                    ADMIN,
                    Value::Null,
                    StatusCode::OK
                )
                .await,
                json!([])
            );
            let unblocked = call(
                &restarted,
                "GET",
                &format!("{issues}?q=payment&blocked=false"),
                ADMIN,
                Value::Null,
                StatusCode::OK,
            )
            .await;
            assert_eq!(unblocked[0]["openBlockerCount"], 0);
        } else {
            let blocked = call(
                &restarted,
                "GET",
                &format!("{blocked_path}&status=in_progress&priority=urgent"),
                ADMIN,
                Value::Null,
                StatusCode::OK,
            )
            .await;
            assert_eq!(blocked[0]["openBlockerCount"], count);
        }
    }
    let literal = call(
        &restarted,
        "GET",
        &format!("{issues}?q=100%25"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(literal.as_array().unwrap().len(), 1);
    let after = call(
        &restarted,
        "GET",
        &format!("{issues}?q=refund&after=z-payment"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(after, json!([]));
    call(
        &restarted,
        "GET",
        &format!("{issues}?status=unknown"),
        ADMIN,
        Value::Null,
        StatusCode::BAD_REQUEST,
    )
    .await;
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn workspace_search_ranks_scoped_matches_and_accesses_all_projects() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query("INSERT INTO pika_projects(id,name) VALUES ('search-north','Parser North'),('search-south','Parser South');")
        .execute(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO pika_issues(project_id,id,title,description,criteria) VALUES
        ('search-north','parser','Language update','Support 100% fidelity for the workspace-search fixture','private criteria'),
        ('search-south','parser','Another parser','Private description','private criteria'),
        ('search-south','query','Parser rules','Description','private criteria')",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO pika_issues(project_id,id,title,description,criteria)
        SELECT 'search-north','a-' || i,'Archived result','parser historical example','' FROM generate_series(1,40) i")
        .execute(&pool).await.unwrap();
    let search = "/v1/workspace/search";
    call(
        &app,
        "GET",
        &format!("{search}?q=parser"),
        OTHER,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let results = call(
        &app,
        "GET",
        &format!("{search}?q=PaRsEr"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(results["hasMore"], true);
    let hits = results["results"].as_array().unwrap();
    assert_eq!(hits.len(), 25);
    assert_eq!(hits[0]["id"], "parser");
    assert_eq!(hits[1]["id"], "parser");
    assert!(
        hits.iter()
            .any(|hit| hit["kind"] == "project" && hit["id"] == "search-south")
    );
    assert!(
        hits.iter()
            .all(|hit| hit.get("description").is_none() && hit.get("criteria").is_none())
    );
    let scoped = call(
        &app,
        "GET",
        &format!("{search}?q=search-north%2Fparser"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(scoped["hasMore"], false);
    assert_eq!(scoped["results"][0]["projectId"], "search-north");
    assert_eq!(scoped["results"][0]["issueKey"], "search-north-1");
    let keys = call(
        &app,
        "GET",
        &format!("{search}?q=SEARCH-SOUTH-1"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(keys["results"].as_array().unwrap().len(), 1);
    assert_eq!(keys["results"][0]["issueKey"], "search-south-1");
    let filtered = call(
        &app, "GET", "/v1/projects/search-south/issues?q=SEARCH-SOUTH-1", ADMIN, Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(filtered.as_array().unwrap().len(), 1);
    assert_eq!(filtered[0]["id"], "parser");
    assert_eq!(filtered[0]["issue_key"], "search-south-1");
    let only_issues = call(
        &app,
        "GET",
        &format!("{search}?q=parser&kind=issue"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert!(
        only_issues["results"]
            .as_array()
            .unwrap()
            .iter()
            .all(|hit| hit["kind"] == "issue")
    );
    let only_projects = call(
        &app,
        "GET",
        &format!("{search}?q=parser&kind=project"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    let mut project_ids: Vec<_> = only_projects["results"]
        .as_array().unwrap().iter().map(|hit| {
            assert_eq!(hit["kind"], "project");
            hit["id"].as_str().unwrap()
        }).collect();
    project_ids.sort_unstable();
    assert_eq!(project_ids, ["search-north", "search-south"]);
    assert_eq!(only_projects["hasMore"], false);
    let literal = call(
        &app,
        "GET",
        &format!("{search}?q=100%25%20fidelity"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(literal["results"].as_array().unwrap().len(), 1);
    let blank = call(
        &app,
        "GET",
        &format!("{search}?q=%20"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(blank, json!({"results":[],"hasMore":false}));

    let commit = "24b1e03".to_owned() + &"e".repeat(33);
    sqlx::query(
        "INSERT INTO pika_implementation_tasks(id,project,issue_id,executor_id,request,local_request,trace_id,observation)
         VALUES ('implementation-search-fixture','search-north','parser','test','{\"outcome\":\"Apply the parser changes\"}','{}',repeat('a',32),$1),
                ('implementation-unlinked-fixture','search-north',NULL,'test','{\"outcome\":\"Unlinked task\"}','{}',repeat('b',32),$1)",
    )
    .bind(sqlx::types::Json(json!({"commitSha":commit,"resultDiff":"not part of search"})))
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO pika_review_workflows(id,request) VALUES
         ('task-review-search-fixture','{\"project\":\"search-south\",\"issueId\":\"parser\",\"prompt\":\"Review the parser changes\"}')",
    )
    .execute(&pool).await.unwrap();
    for (query, expected) in [
        ("q=implementation-search-fixture&include_tasks=true", json!({
            "kind":"task","taskKind":"implementation","id":"implementation-search-fixture","title":"Apply the parser changes",
            "projectId":"search-north","projectName":"Parser North","issueId":"parser","issueKey":"search-north-1","commitSha":commit
        })),
        ("q=24B1E03&kind=task", json!({
            "kind":"task","taskKind":"implementation","id":"implementation-search-fixture","title":"Apply the parser changes",
            "projectId":"search-north","projectName":"Parser North","issueId":"parser","issueKey":"search-north-1","commitSha":commit
        })),
        ("q=task-review-search-fixture&include_tasks=true", json!({
            "kind":"task","taskKind":"review","id":"task-review-search-fixture","title":"Review the parser changes",
            "projectId":"search-south","projectName":"Parser South","issueId":"parser","issueKey":"search-south-1","commitSha":null
        })),
    ] {
        let result = call(&app, "GET", &format!("{search}?{query}"), ADMIN, Value::Null, StatusCode::OK).await;
        assert_eq!(result, json!({"results":[expected],"hasMore":false}));
    }
    for (project, id) in [
        ("search-north", "implementation-search-fixture"),
        ("search-south", "task-review-search-fixture"),
    ] {
        let tasks = call(
            &app,
            "GET",
            &format!("{search}?q=THE%20PARSER%20CHANGES&kind=task&project={project}"),
            ADMIN,
            Value::Null,
            StatusCode::OK,
        )
        .await;
        assert_eq!(tasks["results"].as_array().unwrap().len(), 1);
        assert_eq!(tasks["results"][0]["id"], id);
        assert_eq!(tasks["results"][0]["projectId"], project);
    }
    for query in [
        "q=implementation-search-fixture",
        "q=implementation-search-fixture&kind=project&include_tasks=true",
        "q=implementation-unlinked-fixture&include_tasks=true",
        "q=Unlinked%20task&kind=task",
        "q=24B1E03&kind=task&project=search-south",
        "q=24b1e0&kind=task",
    ] {
        let result = call(&app, "GET", &format!("{search}?{query}"), ADMIN, Value::Null, StatusCode::OK).await;
        assert_eq!(result, json!({"results":[],"hasMore":false}));
    }

    sqlx::query(
        "UPDATE pika_implementation_tasks SET state='succeeded', phase='completed',
           observation=observation || $1 WHERE id='implementation-search-fixture'",
    )
    .bind(sqlx::types::Json(json!({
        "patchSha256":"3".repeat(64),
        "resultSummary":{"patchSha256":"3".repeat(64),"markdown":"The parser now preserves Unicode clipboard delimiters."}
    })))
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE pika_review_workflows SET phase='partial', findings=$1 WHERE id='task-review-search-fixture'",
    )
    .bind(sqlx::types::Json(json!([{
        "message":"Unicode delimiters expose a clipboard expansion regression.",
        "file":"parser.rs","line":9,"evidence":"Unindexed raw snippet","severity":"moderate"
    }])))
    .execute(&pool)
    .await
    .unwrap();
    let result_search = async |query| {
        call(&app, "GET", &format!("{search}?q={query}"), ADMIN, Value::Null, StatusCode::OK).await
    };
    let found = result_search("clipboard%20delimiters&kind=task").await;
    let hits = found["results"].as_array().unwrap();
    assert_eq!(hits.len(), 2);
    for (id, excerpt) in [
        ("implementation-search-fixture", "preserves Unicode clipboard delimiters"),
        ("task-review-search-fixture", "clipboard expansion regression"),
    ] {
        let hit = hits.iter().find(|hit| hit["id"] == id).unwrap();
        assert!(hit["excerpt"].as_str().unwrap().contains(excerpt), "{hit}");
    }
    let deduplicated = result_search("parser&kind=task&project=search-north").await;
    assert_eq!(deduplicated["results"].as_array().unwrap().len(), 1);
    for query in ["Unindexed%20raw%20snippet&kind=task", "not%20part%20of%20search&kind=task",
                  "clipboard%20delimiters&kind=issue"] {
        assert_eq!(result_search(query).await, json!({"results":[],"hasMore":false}));
    }
    sqlx::query("UPDATE pika_issues SET archived_at=now() WHERE project_id='search-south' AND id='parser'")
        .execute(&pool).await.unwrap();
    let after_archive = result_search("clipboard%20delimiters&kind=task").await;
    assert_eq!(after_archive["results"].as_array().unwrap().len(), 1);
    assert_eq!(after_archive["results"][0]["id"], "implementation-search-fixture");

    let input = json!({"title":"Stable reference","description":"An issue to replay","criteria":""});
    let first = "/v1/projects/search-south/issues/new-first";
    let second = "/v1/projects/search-south/issues/new-second";
    let (created, other) = tokio::join!(
        call(&app, "PUT", first, ADMIN, input.clone(), StatusCode::CREATED),
        call(&app, "PUT", second, ADMIN, input.clone(), StatusCode::CREATED),
    );
    let mut issued = [created["issue_key"].as_str().unwrap(), other["issue_key"].as_str().unwrap()];
    issued.sort_unstable();
    assert_eq!(issued, ["search-south-3", "search-south-4"]);
    let saved = call(&app, "PUT", first, ADMIN, input.clone(), StatusCode::OK).await;
    assert_eq!(saved["issue_key"], created["issue_key"]);
    let detail = call(&app, "GET", first, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(detail["issue_key"], created["issue_key"]);
    let next = call(
        &app, "PUT", "/v1/projects/search-south/issues/new-third", ADMIN, input, StatusCode::CREATED,
    )
    .await;
    assert_eq!(next["issue_key"], "search-south-5");
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn issue_archive_hides_issues_without_losing_work_or_original_links() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let db = sqlx::PgPool::connect(&url).await.unwrap();
    let project = "/v1/projects/archive-test";
    let list = format!("{project}/issues");
    let issue = format!("{list}/kept-issue");
    let archive = format!("{issue}/archive");
    call(
        &app, "PUT", project, ADMIN, json!({"name":"Archive test"}), StatusCode::CREATED,
    )
    .await;
    let draft = json!({"title":"Close the gap","description":"Distinct searchable text","criteria":"","status":"in_progress"});
    let original = call(&app, "PUT", &issue, ADMIN, draft, StatusCode::CREATED).await;
    assert!(original["archived_at"].is_null());
    let review = call(
        &app, "POST", "/v1/tasks", ADMIN,
        json!({
            "requestId":"archive-review","project":"archive-test","issueId":"kept-issue","outcome":"Review the retained issue",
            "review":{"revision":"a".repeat(40),"patch":"diff --git a/a b/a\nnew file mode 100644\nindex 0000000..e69de29\n"}
        }),
        StatusCode::ACCEPTED,
    )
    .await;
    sqlx::query(
        "INSERT INTO pika_issues(project_id,id,title,description,criteria,archived_at)
         SELECT 'archive-test','filler-' || lpad(i::text,3,'0'),'Archived filler','','',statement_timestamp()
         FROM generate_series(1,101) i",
    )
    .execute(&db)
    .await
    .unwrap();
    let active = call(&app, "GET", &list, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(active.as_array().unwrap().len(), 1);
    assert_eq!(active[0]["id"], "kept-issue");
    let next_page = call(
        &app, "GET", &format!("{list}?archived=true&after=filler-100"), ADMIN, Value::Null, StatusCode::OK,
    )
    .await;
    assert_eq!(next_page.as_array().unwrap().len(), 1);
    assert_eq!(next_page[0]["id"], "filler-101");

    let request = json!({"version":1,"archived":true});
    call(&app, "PUT", &archive, OTHER, request.clone(), StatusCode::UNAUTHORIZED).await;
    let (archived, replay) = tokio::join!(
        call(&app, "PUT", &archive, ADMIN, request.clone(), StatusCode::OK),
        call(&app, "PUT", &archive, ADMIN, request, StatusCode::OK),
    );
    assert_eq!(archived, replay);
    assert_eq!(archived["version"], 2);
    assert_eq!(archived["archived"], true);
    assert!(archived["archivedAt"].is_string());
    assert_eq!(
        call(&app, "GET", &list, ADMIN, Value::Null, StatusCode::OK).await,
        json!([])
    );
    let archive_search = call(
        &app, "GET", &format!("{list}?archived=true&q=close%20the%20gap"), ADMIN, Value::Null, StatusCode::OK,
    )
    .await;
    assert_eq!(archive_search.as_array().unwrap().len(), 1);
    assert_eq!(archive_search[0]["issue_key"], original["issue_key"]);
    let detail = call(&app, "GET", &issue, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(detail["status"], "in_progress");
    assert_eq!(detail["archived_at"], archived["archivedAt"]);
    assert_eq!(detail["issue_key"], original["issue_key"]);

    let search = "/v1/workspace/search";
    for query in ["close%20the%20gap", "distinct%20searchable%20text", "kept"] {
        let hidden = call(
            &app, "GET", &format!("{search}?q={query}&kind=issue"), ADMIN, Value::Null, StatusCode::OK,
        )
        .await;
        assert_eq!(hidden["results"], json!([]));
    }
    for query in ["ARCHIVE-TEST-1", "KEPT-ISSUE", "archive-test%2Fkept-issue"] {
        let exact = call(
            &app, "GET", &format!("{search}?q={query}&kind=issue"), ADMIN, Value::Null, StatusCode::OK,
        )
        .await;
        assert_eq!(exact["results"].as_array().unwrap().len(), 1);
        assert_eq!(exact["results"][0]["id"], "kept-issue");
        assert_eq!(exact["results"][0]["archived"], true);
    }
    let review_id = review["id"].as_str().unwrap();
    let linked = call(
        &app, "GET", &format!("{search}?q={review_id}&kind=task"), ADMIN, Value::Null, StatusCode::OK,
    )
    .await;
    assert_eq!(linked["results"][0]["issueId"], "kept-issue");

    call(
        &app, "PUT", &archive, ADMIN, json!({"version":1,"archived":false}), StatusCode::CONFLICT,
    )
    .await;
    let restored = call(
        &app, "PUT", &archive, ADMIN, json!({"version":2,"archived":false}), StatusCode::OK,
    )
    .await;
    assert_eq!(restored, json!({"version":3,"archived":false,"archivedAt":null}));
    let active = call(&app, "GET", &list, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(active[0]["id"], "kept-issue");
    assert_eq!(active[0]["status"], "in_progress");
    let history = call(
        &app, "GET", &format!("{issue}/activity"), ADMIN, Value::Null, StatusCode::OK,
    )
    .await;
    let edits: Vec<_> = history["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|event| event["kind"] == "edited")
        .collect();
    assert_eq!(edits.len(), 2);
    assert_eq!(edits[0]["changes"], json!({"archived":false}));
    assert_eq!(edits[1]["changes"], json!({"archived":true}));
    assert_eq!(edits[1]["author"], json!({"kind":"administrator_token"}));

    let second = format!("{list}/second-issue");
    call(&app, "PUT", &second, ADMIN, json!({
        "title":"Second issue","description":"Retained description","criteria":"",
    }), StatusCode::CREATED).await;
    let batch_path = format!("{project}/issue-archive");
    let batch = |first, second, archived| json!({
        "issues":[{"id":"second-issue","version":second},{"id":"kept-issue","version":first}],
        "archived":archived,
    });
    call(&app, "PUT", &batch_path, OTHER, batch(3, 1, true), StatusCode::UNAUTHORIZED).await;
    call(&app, "PUT", &batch_path, ADMIN, batch(2, 1, true), StatusCode::CONFLICT).await;
    let active = call(&app, "GET", &list, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(active.as_array().unwrap().len(), 2);

    let (first, second_replay) = tokio::join!(
        call(&app, "PUT", &batch_path, ADMIN, batch(3, 1, true), StatusCode::OK),
        call(&app, "PUT", &batch_path, ADMIN, batch(3, 1, true), StatusCode::OK),
    );
    let mut counts = [first["updated"].as_u64().unwrap(), second_replay["updated"].as_u64().unwrap()];
    counts.sort();
    assert_eq!(counts, [0, 2]);
    assert_eq!(call(&app, "GET", &list, ADMIN, Value::Null, StatusCode::OK).await, json!([]));

    call(&app, "PUT", &archive, ADMIN, json!({"version":4,"archived":false}), StatusCode::OK).await;
    call(&app, "PUT", &batch_path, ADMIN, batch(4, 2, false), StatusCode::CONFLICT).await;
    assert!(call(&app, "GET", &second, ADMIN, Value::Null, StatusCode::OK).await["archived_at"].is_string());
    assert_eq!(
        call(&app, "PUT", &batch_path, ADMIN, batch(5, 2, false), StatusCode::OK).await,
        json!({"updated":1}),
    );
    assert_eq!(
        call(&app, "PUT", &batch_path, ADMIN, batch(5, 2, false), StatusCode::OK).await,
        json!({"updated":0}),
    );
    let history = call(&app, "GET", &format!("{second}/activity"), ADMIN, Value::Null, StatusCode::OK).await;
    let archive_events = history["events"].as_array().unwrap().iter().filter_map(|event|
        event["changes"]["archived"].as_bool()
    ).collect::<Vec<_>>();
    assert_eq!(archive_events, [false, true]);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn issue_due_dates_filter_before_pagination_and_record_changes() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query("INSERT INTO pika_projects(id,name) VALUES ('calendar','Calendar')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO pika_issues(project_id,id,title,description,criteria)
         SELECT 'calendar', 'issue-' || lpad(n::text,3,'0'), 'Issue','Description',''
         FROM generate_series(1,101) n",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO pika_issues(project_id,id,title,description,criteria,status,due_date)
         VALUES ('calendar','z-closed','Closed','Description','','done','2028-02-28'),
                ('calendar','z-today','Today','Description','','todo','2028-03-01'),
                ('calendar','z-future','Future','Description','','todo','2028-03-02')",
    )
    .execute(&pool)
    .await
    .unwrap();

    let issue = "/v1/projects/calendar/issues/z-due";
    let missing = Value::Null;
    let fields = json!({"title":"Due","description":"Description","criteria":""});
    let mut new = fields.clone();
    new["dueDate"] = json!("2026-02-29");
    call(
        &app,
        "PUT",
        issue,
        ADMIN,
        new.clone(),
        StatusCode::BAD_REQUEST,
    )
    .await;
    new["dueDate"] = json!("2028-02-29");
    assert_eq!(
        call(&app, "PUT", issue, ADMIN, new, StatusCode::CREATED).await["due_date"],
        "2028-02-29"
    );
    for (filter, expected) in [
        ("overdue", "z-due"),
        ("today", "z-today"),
        ("upcoming", "z-future"),
    ] {
        let list = format!("/v1/projects/calendar/issues?due={filter}&on=2028-03-01");
        let page = call(&app, "GET", &list, ADMIN, missing.clone(), StatusCode::OK).await;
        assert_eq!(page.as_array().unwrap().len(), 1);
        assert_eq!(page[0]["id"], expected);
    }
    let mut edit = fields.clone();
    edit["version"] = json!(1);
    edit["title"] = json!("Title changed without due date");
    assert_eq!(
        call(&app, "PATCH", issue, ADMIN, edit.clone(), StatusCode::OK).await["due_date"],
        "2028-02-29"
    );
    edit["version"] = json!(2);
    edit["dueDate"] = Value::Null;
    assert!(
        call(&app, "PATCH", issue, ADMIN, edit.clone(), StatusCode::OK).await["due_date"].is_null()
    );
    edit["version"] = json!(3);
    edit["dueDate"] = json!("2028-03-02");
    call(&app, "PATCH", issue, ADMIN, edit, StatusCode::OK).await;
    let activity = call(
        &app,
        "GET",
        &format!("{issue}/activity"),
        ADMIN,
        missing,
        StatusCode::OK,
    )
    .await;
    let dates: Vec<_> = activity["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|event| event["changes"].get("dueDate").cloned())
        .collect();
    assert_eq!(
        dates,
        vec![
            json!({"from":null,"to":"2028-03-02"}),
            json!({"from":"2028-02-29","to":null})
        ]
    );
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn sub_issues_are_atomic_project_scoped_and_cycle_free() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query("INSERT INTO pika_projects(id,name) VALUES ('tree','Tree'),('other','Other')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO pika_issues(project_id,id,title,description,criteria)
         VALUES ('tree','root','Root','Description',''),('tree','first','First','Description',''),
                ('tree','second','Second','Description',''),('tree','left','Left','Description',''),
                ('tree','right','Right','Description',''),('other','foreign','Foreign','Description','')",
    ).execute(&pool).await.unwrap();
    let tree = "/v1/projects/tree/issues";
    let attached = |parent: &str, child: &str| format!("{tree}/{parent}/sub-issues/{child}");
    let new_issue = format!("{tree}/added");
    let mut child = json!({"title":"Added","description":"Description","criteria":"","parentIssueId":"foreign"});
    call(
        &app,
        "PUT",
        &new_issue,
        ADMIN,
        child.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "GET",
        &new_issue,
        ADMIN,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;
    child["parentIssueId"] = json!("root");
    let created = call(
        &app,
        "PUT",
        &new_issue,
        ADMIN,
        child.clone(),
        StatusCode::CREATED,
    )
    .await;
    assert_eq!(created["parent_issue_id"], "root");
    call(&app, "PUT", &new_issue, ADMIN, child, StatusCode::OK).await;
    let root_first = attached("root", "first");
    call(
        &app,
        "PUT",
        &root_first,
        OTHER,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "PUT",
        &root_first,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &root_first,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &attached("first", "second"),
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &attached("second", "root"),
        ADMIN,
        Value::Null,
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "PUT",
        &attached("second", "added"),
        ADMIN,
        Value::Null,
        StatusCode::CONFLICT,
    )
    .await;

    let update = json!({"version":1,"title":"First","description":"Description","criteria":"","status":"done"});
    call(
        &app,
        "PATCH",
        &format!("{tree}/first"),
        ADMIN,
        update,
        StatusCode::OK,
    )
    .await;
    let list = format!("{tree}/root/sub-issues");
    let result = call(&app, "GET", &list, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(result["parent"], Value::Null);
    assert_eq!(result["total"], 2);
    assert_eq!(result["completed"], 1);
    assert_eq!(result["children"][1]["status"], "done");
    assert_eq!(result["nextCursor"], Value::Null);
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{tree}/added/sub-issues"),
            ADMIN,
            Value::Null,
            StatusCode::OK
        )
        .await["parent"]["id"],
        "root"
    );
    call(
        &app,
        "DELETE",
        &root_first,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "DELETE",
        &root_first,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    assert_eq!(
        call(&app, "GET", &list, ADMIN, Value::Null, StatusCode::OK).await["total"],
        1
    );
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{tree}/first"),
            ADMIN,
            Value::Null,
            StatusCode::OK
        )
        .await["status"],
        "done"
    );

    let link = |uri: String| {
        let app = app.clone();
        async move {
            app.oneshot(
                Request::put(uri)
                    .header("authorization", format!("Bearer {ADMIN}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap()
            .status()
        }
    };
    let (left, right) = tokio::join!(
        link(attached("left", "right")),
        link(attached("right", "left"))
    );
    let mut results = [left, right];
    results.sort();
    assert_eq!(results, [StatusCode::NO_CONTENT, StatusCode::CONFLICT]);

    sqlx::query(
        "INSERT INTO pika_issues(project_id,id,title,description,criteria,parent_issue_id)
         SELECT 'tree','leaf-' || lpad(n::text,3,'0'),'Leaf','Description','','root'
         FROM generate_series(1,101) n",
    )
    .execute(&pool)
    .await
    .unwrap();
    let first_page = call(&app, "GET", &list, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(first_page["total"], 102);
    assert_eq!(first_page["children"].as_array().unwrap().len(), 100);
    let cursor = first_page["nextCursor"].as_str().unwrap();
    let next_page = call(
        &app,
        "GET",
        &format!("{list}?after={cursor}"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(next_page["total"], 102);
    assert_eq!(next_page["children"].as_array().unwrap().len(), 2);
    assert_eq!(next_page["nextCursor"], Value::Null);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn issue_labels_are_idempotent_project_scoped_and_filter_before_pagination() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query("INSERT INTO pika_projects(id,name) VALUES ('labels','Labels'),('other','Other')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO pika_issues(project_id,id,title,description,criteria)
         SELECT 'labels', 'issue-' || lpad(n::text,3,'0'), 'Issue ' || n,'Description',''
         FROM generate_series(1,102) n
         UNION ALL SELECT 'other','issue-102','Other issue','Description',''",
    )
    .execute(&pool)
    .await
    .unwrap();
    let catalog = "/v1/projects/labels/labels";
    call(
        &app,
        "GET",
        catalog,
        OTHER,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "POST",
        catalog,
        ADMIN,
        json!({"name":"  "}),
        StatusCode::BAD_REQUEST,
    )
    .await;
    let label = call(
        &app,
        "POST",
        catalog,
        ADMIN,
        json!({"name":" Onboarding "}),
        StatusCode::CREATED,
    )
    .await;
    let retry = call(
        &app,
        "POST",
        catalog,
        ADMIN,
        json!({"name":"onboarding"}),
        StatusCode::OK,
    )
    .await;
    assert_eq!(label, retry);
    assert_eq!(label["name"], "Onboarding");
    let label_id = label["id"].as_str().unwrap();
    let foreign = format!("/v1/projects/other/issues/issue-102/labels/{label_id}");
    call(
        &app,
        "PUT",
        &foreign,
        ADMIN,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;
    assert_eq!(
        call(
            &app,
            "GET",
            "/v1/projects/other/labels",
            ADMIN,
            Value::Null,
            StatusCode::OK
        )
        .await,
        json!([])
    );
    let issue = "/v1/projects/labels/issues/issue-102";
    let membership = format!("{issue}/labels/{label_id}");
    for _ in 0..2 {
        call(
            &app,
            "PUT",
            &membership,
            ADMIN,
            Value::Null,
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    assert_eq!(
        call(&app, "GET", issue, ADMIN, Value::Null, StatusCode::OK).await["labels"],
        json!([label])
    );
    let filter = format!("/v1/projects/labels/issues?status=backlog&label={label_id}");
    let filtered = call(&app, "GET", &filter, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(filtered.as_array().unwrap().len(), 1);
    assert_eq!(filtered[0]["id"], "issue-102");
    assert_eq!(filtered[0]["labels"], json!([label]));
    for _ in 0..2 {
        call(
            &app,
            "DELETE",
            &membership,
            ADMIN,
            Value::Null,
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    assert_eq!(
        call(&app, "GET", &filter, ADMIN, Value::Null, StatusCode::OK).await,
        json!([])
    );
    assert_eq!(
        call(&app, "GET", catalog, ADMIN, Value::Null, StatusCode::OK).await,
        json!([label])
    );
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn batch_issue_triage_is_atomic_and_deduplicates_unblocked_notifications() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query("INSERT INTO pika_projects(id,name) VALUES ('batch','Batch'),('other','Other')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO pika_issues(project_id,id,title,description,criteria,status) VALUES
         ('batch','first','First','Keep description','Keep criteria','todo'),
         ('batch','second','Second','Keep description','Keep criteria','todo'),
         ('batch','closed-together','Closed together','Keep description','Keep criteria','todo'),
         ('other','open-target','Open target','Keep description','Keep criteria','todo')",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO pika_issue_relations(kind,source_project,source_issue,target_project,target_issue) VALUES
         ('blocks','batch','first','other','open-target'),
         ('blocks','batch','second','other','open-target'),
         ('blocks','batch','first','batch','closed-together')",
    ).execute(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO pika_issue_follows(project_id,issue_id,account_key) VALUES
         ('other','open-target','follower'),('batch','closed-together','follower')",
    )
    .execute(&pool)
    .await
    .unwrap();
    let path = "/v1/projects/batch/issues";
    let valid = json!({"issues":[{"id":"second","version":1},{"id":"first","version":1},
                                {"id":"closed-together","version":1}],"status":"done","priority":"high"});
    call(
        &app,
        "PATCH",
        path,
        OTHER,
        valid.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let mut stale = valid.clone();
    stale["issues"][0]["version"] = json!(2);
    call(&app, "PATCH", path, ADMIN, stale, StatusCode::CONFLICT).await;
    let mut duplicate = valid.clone();
    duplicate["issues"][0] = duplicate["issues"][1].clone();
    call(
        &app,
        "PATCH",
        path,
        ADMIN,
        duplicate,
        StatusCode::BAD_REQUEST,
    )
    .await;
    let before = call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await;
    assert!(
        before
            .as_array()
            .unwrap()
            .iter()
            .all(|issue| issue["status"] == "todo" && issue["version"] == 1)
    );

    assert_eq!(
        call(&app, "PATCH", path, ADMIN, valid, StatusCode::OK).await,
        json!({"updated":3})
    );
    let after = call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await;
    assert!(
        after
            .as_array()
            .unwrap()
            .iter()
            .all(|issue| issue["status"] == "done"
                && issue["priority"] == "high"
                && issue["version"] == 2
                && issue["description"] == "Keep description"
                && issue["criteria"] == "Keep criteria")
    );
    let notices: Vec<String> = sqlx::query_scalar(
        "SELECT issue_id FROM pika_workspace_notifications WHERE kind='unblocked' ORDER BY id",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(notices, ["open-target"]);
    let (edits,): (i64,) =
        sqlx::query_as("SELECT count(*) FROM pika_issue_edits WHERE project_id='batch'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(edits, 3);
    let no_change = json!({"issues":[{"id":"first","version":2}],"status":"done"});
    assert_eq!(
        call(&app, "PATCH", path, ADMIN, no_change, StatusCode::OK).await,
        json!({"updated":0})
    );
    assert_eq!(
        call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await,
        after
    );

    let edit_priority = |priority: &'static str, first: &'static str, second: &'static str| {
        let app = app.clone();
        async move {
            let body = json!({"issues":[{"id":first,"version":2},{"id":second,"version":2}],"priority":priority});
            let request = Request::builder()
                .method("PATCH")
                .uri(path)
                .header("authorization", format!("Bearer {ADMIN}"))
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap();
            app.oneshot(request).await.unwrap().status()
        }
    };
    let (low, urgent) = tokio::join!(
        edit_priority("low", "first", "second"),
        edit_priority("urgent", "second", "first")
    );
    let winning_priority = match (low, urgent) {
        (StatusCode::OK, StatusCode::CONFLICT) => "low",
        (StatusCode::CONFLICT, StatusCode::OK) => "urgent",
        statuses => panic!("expected exactly one committed update, got {statuses:?}"),
    };
    let after_race = call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await;
    for issue in after_race.as_array().unwrap() {
        if issue["id"] == "closed-together" {
            assert_eq!(issue["priority"], "high");
            assert_eq!(issue["version"], 2);
        } else {
            assert_eq!(issue["priority"], winning_priority);
            assert_eq!(issue["version"], 3);
        }
    }
    let selection = json!([{"id":"first","version":3},{"id":"second","version":3}]);
    let set_date = |selection: &Value, date: Value| json!({"issues":selection,"dueDate":date});
    call(
        &app, "PATCH", path, ADMIN, set_date(&selection, json!("2027-02-29")), StatusCode::BAD_REQUEST,
    ).await;
    let mut stale_dates = selection.clone();
    stale_dates[0]["version"] = json!(2);
    call(
        &app, "PATCH", path, ADMIN, set_date(&stale_dates, json!("2028-02-29")), StatusCode::CONFLICT,
    ).await;
    assert_eq!(call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await, after_race);
    assert_eq!(
        call(&app, "PATCH", path, ADMIN, set_date(&selection, json!("2028-02-29")), StatusCode::OK).await,
        json!({"updated":2})
    );
    let selection = json!([{"id":"first","version":4},{"id":"second","version":4}]);
    assert_eq!(
        call(&app, "PATCH", path, ADMIN, set_date(&selection, json!("2028-02-29")), StatusCode::OK).await,
        json!({"updated":0})
    );
    let scheduled = call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await;
    for issue in scheduled.as_array().unwrap() {
        if issue["id"] == "closed-together" {
            assert!(issue["due_date"].is_null());
            assert_eq!(issue["version"], 2);
        } else {
            assert_eq!(issue["due_date"], "2028-02-29");
            assert_eq!(issue["priority"], winning_priority);
            assert_eq!(issue["version"], 4);
        }
    }
    assert_eq!(
        call(&app, "PATCH", path, ADMIN, set_date(&selection, Value::Null), StatusCode::OK).await,
        json!({"updated":2})
    );
    let recorded: Vec<Value> = sqlx::query_scalar(
        "SELECT changes->'dueDate' FROM pika_issue_edits
         WHERE project_id='batch' AND issue_id='first' AND changes ? 'dueDate'
         ORDER BY version",
    ).fetch_all(&pool).await.unwrap();
    assert_eq!(recorded, [
        json!({"from":null,"to":"2028-02-29"}),
        json!({"from":"2028-02-29","to":null}),
    ]);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn duplicate_issues_close_and_restore_across_projects_without_moving_work() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_implementation_executors(
            &json!({"duplicate-a":{"executorId":"solver","token":GRANT}}).to_string(),
        )
        .unwrap()
        .router();
    let source = "/v1/projects/duplicate-a/issues/report";
    let original = "/v1/projects/duplicate-b/issues/canonical";
    let mark = format!("{source}/duplicate");
    for project in ["duplicate-a", "duplicate-b"] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}"),
            ADMIN,
            json!({"name":project}),
            StatusCode::CREATED,
        )
        .await;
    }
    for (path, title) in [
        (source, "Duplicate report"),
        (original, "Original report"),
        ("/v1/projects/duplicate-a/issues/other", "Another report"),
    ] {
        call(&app, "PUT", path, ADMIN, json!({"title":title,"description":"Work request","criteria":"","status":"in_progress"}), StatusCode::CREATED).await;
    }
    let task = json!({"requestId":"old-work","project":"duplicate-a","issueId":"report","outcome":"Resolve report"});
    let previous_task = call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        task.clone(),
        StatusCode::ACCEPTED,
    )
    .await;
    let review = json!({
        "requestId":"old-review","project":"duplicate-a","issueId":"report","outcome":"Review",
        "review":{"revision":"a".repeat(40),"patch":"diff --git a/settings b/settings\n--- a/settings\n+++ b/settings\n@@ -1 +1 @@\n-old\n+new\n"}
    });
    call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        review.clone(),
        StatusCode::ACCEPTED,
    )
    .await;

    let designation = json!({"version":1,"targetProject":"duplicate-b","targetIssue":"canonical"});
    call(
        &app,
        "PUT",
        &mark,
        OTHER,
        designation.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "PUT",
        &mark,
        ADMIN,
        json!({"version":1,"targetProject":"duplicate-a","targetIssue":"report"}),
        StatusCode::BAD_REQUEST,
    )
    .await;
    let source_block = format!("{source}/relations/blocks/duplicate-a/other");
    call(
        &app,
        "PUT",
        &source_block,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    let conflict = call(
        &app,
        "PUT",
        &mark,
        ADMIN,
        designation.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(
        conflict["error"],
        "Link the original issue as a blocker of this issue's open dependents before marking it as a duplicate."
    );
    let original_block = format!("{source}/relations/blocks/duplicate-b/canonical");
    call(
        &app,
        "PUT",
        &original_block,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    let conflict = call(
        &app,
        "PUT",
        &mark,
        ADMIN,
        designation.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(
        conflict["error"],
        "Remove this issue's block on the original issue before marking it as a duplicate."
    );
    call(
        &app,
        "DELETE",
        &original_block,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{original}/relations/blocks/duplicate-a/other"),
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    for _ in 0..2 {
        call(
            &app,
            "PUT",
            &mark,
            ADMIN,
            designation.clone(),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    let duplicate = call(&app, "GET", source, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(duplicate["version"], 2);
    assert_eq!(duplicate["status"], "canceled");
    assert_eq!(
        duplicate["duplicateOf"],
        json!({"project":"duplicate-b","issue":"canonical","title":"Original report","status":"in_progress"})
    );
    assert_eq!(duplicate["duplicate_of_issue_id"], "canonical");
    let incoming = call(
        &app,
        "GET",
        &format!("{original}/relations"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        incoming["relations"],
        json!([
            {"kind":"blocks","project":"duplicate-a","issue":"other","title":"Another report","status":"in_progress"},
            {"kind":"has_duplicate","project":"duplicate-a","issue":"report","title":"Duplicate report","status":"canceled"}
        ])
    );
    let blocked = call(
        &app,
        "GET",
        "/v1/projects/duplicate-a/issues?blocked=true",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(blocked[0]["id"], "other");
    assert_eq!(blocked[0]["openBlockerCount"], 1);
    let database = sqlx::PgPool::connect(&url).await.unwrap();
    let stored: String = sqlx::query_scalar(
        "SELECT kind FROM pika_issue_relation_events WHERE is_duplicate AND added",
    )
    .fetch_one(&database)
    .await
    .unwrap();
    assert_eq!(stored, "related");
    for (path, relationship) in [(source, "duplicate_of"), (original, "has_duplicate")] {
        let activity = call(
            &app,
            "GET",
            &format!("{path}/activity"),
            ADMIN,
            Value::Null,
            StatusCode::OK,
        )
        .await;
        assert_eq!(
            activity["events"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|event| event["relationship"] == relationship && event["added"] == true)
                .count(),
            1
        );
    }
    for (path, target) in [
        (format!("{original}/duplicate"), "other"),
        (
            "/v1/projects/duplicate-a/issues/other/duplicate".to_owned(),
            "report",
        ),
    ] {
        call(
            &app,
            "PUT",
            &path,
            ADMIN,
            json!({"version":1,"targetProject":"duplicate-a","targetIssue":target}),
            StatusCode::CONFLICT,
        )
        .await;
    }
    call(&app, "PATCH", source, ADMIN,
        json!({"version":2,"title":"Duplicate report","description":"Work request","criteria":"","status":"todo"}),
        StatusCode::CONFLICT).await;
    let issues = "/v1/projects/duplicate-a/issues";
    call(&app, "PATCH", issues, ADMIN,
        json!({"issues":[{"id":"report","version":2},{"id":"other","version":1}],"status":"todo","priority":"high"}),
        StatusCode::CONFLICT).await;
    let other = call(
        &app,
        "GET",
        "/v1/projects/duplicate-a/issues/other",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(other["version"], 1);
    let results = call(
        &app,
        "GET",
        &format!("{issues}?status=canceled"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(results[0]["duplicate_of_issue_id"], "canonical");
    call(
        &app,
        "PATCH",
        issues,
        ADMIN,
        json!({"issues":[{"id":"report","version":2}],"priority":"high"}),
        StatusCode::OK,
    )
    .await;

    let replay = call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        task.clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(replay["id"], previous_task["id"]);
    assert_eq!(replay["state"], "queued");
    call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        review.clone(),
        StatusCode::OK,
    )
    .await;
    for (mut payload, id) in [(task, "new-work"), (review, "new-review")] {
        payload["requestId"] = json!(id);
        let error = call(
            &app,
            "POST",
            "/v1/tasks",
            ADMIN,
            payload,
            StatusCode::CONFLICT,
        )
        .await;
        assert_eq!(error["error"], "Start new work from the original issue.");
    }
    for planning in [false, true] {
        let mut group = json!({
            "requestId": format!("duplicate-group-{planning}"),
            "outcome": "Finish related work",
            "targets": [
                {"project":"duplicate-a","issueId":"report"},
                {"project":"duplicate-b","issueId":"canonical"}
            ]
        });
        if planning {
            group["planningProject"] = json!("duplicate-a");
        }
        let error = call(
            &app,
            "POST",
            "/v1/task-groups",
            ADMIN,
            group,
            StatusCode::CONFLICT,
        )
        .await;
        assert_eq!(error["error"], "Start new work from the original issue.");
    }

    call(
        &app,
        "DELETE",
        &mark,
        ADMIN,
        json!({"version":2}),
        StatusCode::CONFLICT,
    )
    .await;
    for _ in 0..2 {
        call(
            &app,
            "DELETE",
            &mark,
            ADMIN,
            json!({"version":3}),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    let restored = call(&app, "GET", source, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(restored["version"], 4);
    assert_eq!(restored["status"], "in_progress");
    assert_eq!(restored["priority"], "high");
    assert_eq!(restored["duplicateOf"], Value::Null);
    let activity = call(
        &app,
        "GET",
        &format!("{source}/activity"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        activity["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|event| event["relationship"] == "duplicate_of" && event["added"] == false)
            .count(),
        1
    );

    let race = async |path: String, version: i64, target_project: &str, target_issue: &str| {
        let request = Request::builder()
            .method("PUT")
            .uri(path)
            .header("authorization", format!("Bearer {ADMIN}"))
            .header("content-type", "application/json")
            .body(Body::from(
                json!({
                    "version":version,"targetProject":target_project,"targetIssue":target_issue,
                })
                .to_string(),
            ))
            .unwrap();
        app.clone().oneshot(request).await.unwrap().status()
    };
    let (forward, reverse) = tokio::join!(
        race(mark, 4, "duplicate-b", "canonical"),
        race(format!("{original}/duplicate"), 1, "duplicate-a", "report"),
    );
    assert!([forward, reverse].contains(&StatusCode::NO_CONTENT));
    assert!([forward, reverse].contains(&StatusCode::CONFLICT));
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn issue_relations_are_reciprocal_and_reject_concurrent_cycles() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    for project in ["relations-a", "relations-b"] {
        let path = format!("/v1/projects/{project}");
        call(
            &app,
            "PUT",
            &path,
            ADMIN,
            json!({"name":project}),
            StatusCode::CREATED,
        )
        .await;
        for issue in ["first", "second"] {
            call(
                &app,
                "PUT",
                &format!("{path}/issues/{issue}"),
                ADMIN,
                json!({"title":issue,"description":"Linked work","criteria":"","status":"todo"}),
                StatusCode::CREATED,
            )
            .await;
        }
    }
    let a = "/v1/projects/relations-a/issues/first/relations";
    let b = "/v1/projects/relations-b/issues/first/relations";
    let c = "/v1/projects/relations-a/issues/second/relations";
    let d = "/v1/projects/relations-b/issues/second/relations";

    call(&app, "GET", a, OTHER, Value::Null, StatusCode::UNAUTHORIZED).await;
    let related = format!("{a}/related/relations-b/first");
    let reciprocal = format!("{b}/related/relations-a/first");
    call(
        &app,
        "PUT",
        &related,
        OTHER,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    for link in [&related, &reciprocal] {
        call(
            &app,
            "PUT",
            link,
            ADMIN,
            Value::Null,
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    assert_eq!(
        call(&app, "GET", b, ADMIN, Value::Null, StatusCode::OK).await,
        json!({"relations":[{"kind":"related","project":"relations-a","issue":"first","title":"first","status":"todo"}]})
    );

    call(
        &app,
        "PUT",
        &format!("{b}/blocked_by/relations-a/first"),
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{b}/blocks/relations-a/second"),
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{c}/blocks/relations-a/first"),
        ADMIN,
        Value::Null,
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{c}/related/relations-a/second"),
        ADMIN,
        Value::Null,
        StatusCode::BAD_REQUEST,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{c}/related/relations-b/missing"),
        ADMIN,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;

    let put = |uri: String| {
        app.clone().oneshot(
            Request::put(uri)
                .header("authorization", format!("Bearer {ADMIN}"))
                .body(Body::empty())
                .unwrap(),
        )
    };
    let (forward, reverse) = tokio::join!(
        put(format!("{c}/blocks/relations-b/second")),
        put(format!("{d}/blocks/relations-a/second"))
    );
    let mut outcomes = [forward.unwrap().status(), reverse.unwrap().status()];
    outcomes.sort_unstable();
    assert_eq!(outcomes, [StatusCode::NO_CONTENT, StatusCode::CONFLICT]);

    call(
        &app,
        "DELETE",
        &reciprocal,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    assert_eq!(
        call(&app, "GET", a, ADMIN, Value::Null, StatusCode::OK).await,
        json!({"relations":[{"kind":"blocks","project":"relations-b","issue":"first","title":"first","status":"todo"}]})
    );
    call(
        &app,
        "DELETE",
        &format!("{b}/blocked_by/relations-a/first"),
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    assert_eq!(
        call(&app, "GET", a, ADMIN, Value::Null, StatusCode::OK).await,
        json!({"relations":[]})
    );
    call(
        &app,
        "DELETE",
        &reciprocal,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    let history_a = format!(
        "{}/activity?kind=relation",
        a.trim_end_matches("/relations")
    );
    let history_b = format!(
        "{}/activity?kind=relation",
        b.trim_end_matches("/relations")
    );
    let events_a = call(&app, "GET", &history_a, ADMIN, Value::Null, StatusCode::OK).await;
    let events_b = call(&app, "GET", &history_b, ADMIN, Value::Null, StatusCode::OK).await;
    let entries_a = events_a["events"].as_array().unwrap();
    let entries_b = events_b["events"].as_array().unwrap();
    assert_eq!(entries_a.len(), 4);
    assert_eq!(entries_b.len(), 5);
    let removed = &entries_a[0];
    assert_eq!(removed["relationship"], "blocks");
    assert_eq!(removed["added"], false);
    assert_eq!(
        removed["target"],
        json!({"project":"relations-b","issue":"first","title":"first"})
    );
    assert_eq!(removed["author"], json!({"kind":"administrator_token"}));
    let other_side = entries_b
        .iter()
        .find(|event| event["id"] == removed["id"])
        .unwrap();
    assert_eq!(other_side["relationship"], "blocked_by");
    assert_eq!(other_side["target"]["project"], "relations-a");
    assert_eq!(other_side["at"], removed["at"]);
    let cursor = removed["id"].as_str().unwrap();
    let older = call(
        &app,
        "GET",
        &format!("{history_a}&before={cursor}"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(older["events"], json!(entries_a[1..]));
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn workspace_operator_cannot_administer_devices_or_unlinked_reviews() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let assets = env::temp_dir().join(format!("pika-operator-web-{}", std::process::id()));
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(
        assets.join("central.html"),
        "<!doctype html><title>Workspace</title>",
    )
    .unwrap();
    let server = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    assert!(server.clone().with_workspace_ui(&assets, ADMIN).is_err());
    let app = server.with_workspace_ui(&assets, OTHER).unwrap().router();
    let page = app
        .clone()
        .oneshot(
            Request::get("/workspace/operator-project/first")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(page.status(), StatusCode::OK);
    assert_eq!(page.headers()["x-content-type-options"], "nosniff");
    assert_eq!(page.headers()["cache-control"], "no-store");
    assert!(page.headers().contains_key("content-security-policy"));
    call(
        &app,
        "GET",
        "/v1/operator/session",
        ADMIN,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "GET",
        "/v1/operator/session",
        OTHER,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/projects/operator-project",
        OTHER,
        json!({"name":"Operations"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/projects/operator-project/issues/first",
        OTHER,
        json!({"title":"Issue","description":"Check this","criteria":"Verify."}),
        StatusCode::CREATED,
    )
    .await;
    let request = json!({"id":"operator-unlinked","project":"operator-project","revision":"a".repeat(40),
                         "patch":"diff --git a/settings b/settings\nnew file mode 100644\nindex 0000000..e69de29\n","prompt":"Check the work"});
    call(
        &app,
        "POST",
        "/v1/reviews",
        OTHER,
        request.clone(),
        StatusCode::BAD_REQUEST,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        request,
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "GET",
        "/v1/reviews/operator-unlinked",
        OTHER,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/reviews/operator-unlinked/cancel",
        OTHER,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;
    let unrelated_trace = "0123456789abcdef0123456789abcdef";
    let request = Request::builder()
        .method("POST")
        .uri("/v1/reviews")
        .header("authorization", format!("Bearer {OTHER}"))
        .header("content-type", "application/json")
        .header(
            "traceparent",
            format!("00-{unrelated_trace}-1122334455667788-01"),
        )
        .body(Body::from(
            json!({"id":"operator-linked","project":"operator-project",
            "issueId":"first","revision":"a".repeat(40),"patch":"diff --git a/settings b/settings\nnew file mode 100644\nindex 0000000..e69de29\n","prompt":"Check issue"})
            .to_string(),
        ))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(request).await.unwrap().status(),
        StatusCode::CREATED
    );
    let review = call(
        &app,
        "GET",
        "/v1/reviews/operator-linked",
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_ne!(review["traceId"], unrelated_trace);
    call(&app, "PUT", "/v1/admin/devices/operator-device", OTHER,
        json!({"enrollment_token":GRANT,"projects":["operator-project"],"profiles":["orchestrator"],"capacity":1}), StatusCode::UNAUTHORIZED).await;
    call(&app, "POST", "/v1/jobs", OTHER,
        json!({"id":"operator-job","project":"operator-project","profile":"orchestrator","input":{},"max_attempts":1}), StatusCode::UNAUTHORIZED).await;
    std::fs::remove_dir_all(assets).unwrap();
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn review_tasks_share_durable_state_and_operator_permissions() {
    use base64::{Engine, engine::general_purpose::STANDARD};

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let grant = "91".repeat(32);
    let device = "92".repeat(32);
    let assets = env::temp_dir().join(format!("pika-task-web-{}", std::process::id()));
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("central.html"), "<title>Tasks</title>").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_workspace_ui(&assets, OTHER)
        .unwrap();
    let app = service.router();
    call(
        &app,
        "PUT",
        "/v1/projects/task-project",
        ADMIN,
        json!({"name":"Tasks"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/projects/task-project/issues/safety",
        ADMIN,
        json!({"title":"Review","description":"Check the change","criteria":"Check evidence"}),
        StatusCode::CREATED,
    )
    .await;
    let request = json!({"requestId":"review-run","project":"task-project","issueId":"safety",
        "outcome":"# Audit behavior", "constraints":["Inspect only this revision"],
        "criteria":["Cite a changed line"],"review":{"revision":"a".repeat(40),"patch":"diff --git a/x b/x\nnew file mode 100644\nindex 0000000..e69de29\n"}});
    let mut unlinked = request.clone();
    unlinked.as_object_mut().unwrap().remove("issueId");
    call(
        &app,
        "POST",
        "/v1/tasks",
        OTHER,
        unlinked.clone(),
        StatusCode::BAD_REQUEST,
    )
    .await;
    unlinked["project"] = json!("task-missing-project");
    call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        unlinked,
        StatusCode::NOT_FOUND,
    )
    .await;
    let created = call(
        &app,
        "POST",
        "/v1/tasks",
        OTHER,
        request.clone(),
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(created["id"], "task-review-run");
    assert_eq!(created["state"], "queued");
    assert_eq!(created["outcome"], "# Audit behavior");
    assert_eq!(created["constraints"], request["constraints"]);
    assert_eq!(created["criteria"], request["criteria"]);
    let patch_path = "/v1/tasks/task-review-run/review-patch";
    assert_eq!(call(&app, "GET", patch_path, OTHER, Value::Null, StatusCode::OK).await, request["review"]["patch"]);
    call(&app, "GET", patch_path, DEVICE, Value::Null, StatusCode::UNAUTHORIZED).await;
    assert_eq!(
        call(
            &app,
            "POST",
            "/v1/tasks",
            OTHER,
            request.clone(),
            StatusCode::OK
        )
        .await,
        created
    );
    let mut different = request;
    different["constraints"] = json!(["Changed"]);
    call(
        &app,
        "POST",
        "/v1/tasks",
        OTHER,
        different,
        StatusCode::CONFLICT,
    )
    .await;

    let events = "/v1/tasks/task-review-run/events";
    let initial = call(&app, "GET", events, OTHER, Value::Null, StatusCode::OK).await;
    assert_eq!(initial["events"].as_array().unwrap().len(), 1);
    let accepted = initial["events"][0].clone();
    assert_eq!(accepted["phase"], "planning");
    assert_eq!(accepted["state"], "queued");
    assert!(accepted["createdAtMs"].as_i64().unwrap() > 0);
    let after = format!("{events}?after={}", accepted["cursor"].as_i64().unwrap());
    call(
        &app,
        "GET",
        &format!("{events}?after=-1"),
        OTHER,
        Value::Null,
        StatusCode::BAD_REQUEST,
    )
    .await;
    let listed = call(
        &app,
        "GET",
        "/v1/tasks?project=task-project&issue=safety&state=queued",
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(listed["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(listed["tasks"][0]["id"], created["id"]);
    assert_eq!(listed["tasks"][0]["kind"], "review");
    call(
        &app,
        "GET",
        "/v1/tasks?issue=safety",
        OTHER,
        Value::Null,
        StatusCode::BAD_REQUEST,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/tasks/task-review-run/answer",
        OTHER,
        json!({"questionId":"x","answer":"y"}),
        StatusCode::CONFLICT,
    )
    .await;

    call(&app, "PUT", "/v1/admin/devices/task-device", ADMIN,
        json!({"enrollment_token":grant,"projects":["task-project"],"profiles":["orchestrator"],"capacity":1}),
        StatusCode::CREATED).await;
    call(
        &app,
        "POST",
        "/v1/devices/task-device/enroll",
        &grant,
        json!({"credential":device}),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    service.advance_reviews().await.unwrap();
    assert_eq!(
        call(&app, "GET", &after, OTHER, Value::Null, StatusCode::OK).await["events"],
        json!([])
    );
    let job = call(
        &app,
        "POST",
        "/v1/devices/task-device/claim",
        &device,
        json!({"worker":"planner","profiles":["orchestrator"],"capacity":1}),
        StatusCode::OK,
    )
    .await;
    let artifact: Value = serde_json::from_slice(
        &STANDARD
            .decode(
                job["job"]["input"]["artifact"]["content_base64"]
                    .as_str()
                    .unwrap(),
            )
            .unwrap(),
    )
    .unwrap();
    assert_eq!(artifact["workflow"], "review");
    assert_eq!(
        artifact["prompt"],
        "# Audit behavior\n\nConstraints:\n- Inspect only this revision\n\nAcceptance criteria:\n- Cite a changed line"
    );
    let storage = sqlx::PgPool::connect(&url).await.unwrap();
    let stored: String = sqlx::query_scalar(
        "SELECT request->>'prompt' FROM pika_review_workflows WHERE id = 'task-review-run'",
    )
    .fetch_one(&storage)
    .await
    .unwrap();
    assert_eq!(artifact["prompt"], stored);
    let cancelled = call(
        &app,
        "POST",
        "/v1/tasks/task-review-run/cancel",
        OTHER,
        Value::Null,
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(cancelled["phase"], "cancelling");
    call(
        &app,
        "POST",
        "/v1/devices/task-device/cleanup",
        &device,
        job["key"].clone(),
        StatusCode::NO_CONTENT,
    )
    .await;

    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        json!({"id":"old-task-review","project":"task-project",
        "revision":"a".repeat(40),"patch":"diff --git a/x b/x\nnew file mode 100644\nindex 0000000..e69de29\n","prompt":"Legacy admission"}),
        StatusCode::CREATED,
    )
    .await;
    for (method, suffix) in [
        ("GET", ""),
        ("GET", "/events"),
        ("GET", "/review-patch"),
        ("POST", "/answer"),
        ("POST", "/cancel"),
    ] {
        call(
            &app,
            method,
            &format!("/v1/tasks/old-task-review{suffix}"),
            OTHER,
            Value::Null,
            StatusCode::NOT_FOUND,
        )
        .await;
    }
    assert_eq!(
        call(
            &app,
            "GET",
            "/v1/tasks/old-task-review",
            ADMIN,
            Value::Null,
            StatusCode::OK
        )
        .await["outcome"],
        "Legacy admission"
    );

    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_workspace_ui(&assets, OTHER)
        .unwrap();
    let app = restarted.router();
    restarted.advance_reviews().await.unwrap();
    let replayed = call(&app, "GET", &after, OTHER, Value::Null, StatusCode::OK).await;
    assert_eq!(replayed["state"], "cancelled");
    let transitions = replayed["events"].as_array().unwrap();
    assert_eq!(transitions.len(), 2);
    assert_eq!(transitions[0]["phase"], "cancelling");
    assert_eq!(transitions[1]["phase"], "cancelled");
    assert!(
        transitions[1]["cursor"].as_i64().unwrap() > transitions[0]["cursor"].as_i64().unwrap()
    );
    let visible = call(
        &app,
        "GET",
        "/v1/tasks?project=task-project",
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(visible["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(visible["tasks"][0]["state"], "cancelled");
    std::fs::remove_dir_all(assets).unwrap();
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn task_pages_keep_scoped_cursors_across_state_transitions() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let assets = env::temp_dir().join(format!("pika-task-page-web-{}", std::process::id()));
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("central.html"), "<title>Task pages</title>").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_implementation_executors(
            &json!({"page-work-project":{"executorId":"fixture","token":GRANT}}).to_string(),
        )
        .unwrap()
        .with_workspace_ui(&assets, OTHER)
        .unwrap()
        .router();
    call(
        &app,
        "PUT",
        "/v1/projects/page-project",
        ADMIN,
        json!({"name":"Task pages"}),
        StatusCode::CREATED,
    )
    .await;
    for issue in ["page-issue", "alternate"] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/page-project/issues/{issue}"),
            ADMIN,
            json!({"title":"Review","description":"Check the change","criteria":"Check evidence"}),
            StatusCode::CREATED,
        )
        .await;
    }
    let revision = "a".repeat(40);
    for number in 0..52 {
        call(
            &app,
            "POST",
            "/v1/reviews",
            ADMIN,
            json!({"id":format!("page-review-{number:02}"),
            "project":"page-project", "issueId":"page-issue", "revision":revision,
            "patch":"diff --git a/x b/x\nnew file mode 100644\nindex 0000000..e69de29\n", "prompt":"Read change"}),
            StatusCode::CREATED,
        )
        .await;
    }
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        json!({"id":"page-hidden-review",
        "project":"page-project", "revision":revision,
        "patch":"diff --git a/x b/x\nnew file mode 100644\nindex 0000000..e69de29\n", "prompt":"Read hidden change"}),
        StatusCode::CREATED,
    )
    .await;

    let query = "/v1/tasks?project=page-project&issue=page-issue&state=queued";
    let first = call(&app, "GET", query, OTHER, Value::Null, StatusCode::OK).await;
    let page = first["tasks"].as_array().unwrap();
    assert_eq!(page.len(), 50);
    assert_eq!(page[0]["id"], "page-review-51");
    assert_eq!(page[49]["id"], "page-review-02");
    assert_eq!(first["nextCursor"], "page-review-02");

    let storage = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query("UPDATE pika_review_workflows SET phase = 'failed' WHERE id = 'page-review-02'")
        .execute(&storage)
        .await
        .unwrap();
    let second = call(
        &app,
        "GET",
        &format!("{query}&after=page-review-02"),
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    let page = second["tasks"].as_array().unwrap();
    assert_eq!(page.len(), 2);
    assert_eq!(page[0]["id"], "page-review-01");
    assert_eq!(page[1]["id"], "page-review-00");
    assert!(second["nextCursor"].is_null());
    sqlx::query("UPDATE pika_review_workflows SET phase='waiting' WHERE id IN ('page-review-00','page-review-01','page-hidden-review')")
        .execute(&storage).await.unwrap();
    sqlx::query(
        "INSERT INTO pika_review_questions(workflow_id,round,question,reason,answer) VALUES
        ('page-review-00',1,'Which path?','Need scope.',NULL),
        ('page-review-01',1,'Already handled?','Need scope.','Yes'),
        ('page-hidden-review',1,'Private?','Need scope.',NULL)",
    )
    .execute(&storage)
    .await
    .unwrap();
    call(
        &app,
        "PUT",
        "/v1/projects/page-work-project",
        ADMIN,
        json!({"name":"Executor project"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/projects/page-work-project/issues/work-issue",
        ADMIN,
        json!({"title":"Answer the executor","description":"A linked issue","criteria":""}),
        StatusCode::CREATED,
    )
    .await;
    for request_id in ["has-question", "budget-wait", "answer-pending"] {
        call(&app,"POST","/v1/tasks",OTHER,
            json!({"requestId":request_id,"project":"page-work-project","issueId":"work-issue","outcome":request_id}),StatusCode::ACCEPTED).await;
    }
    sqlx::query("UPDATE pika_implementation_tasks SET phase='waiting',state='waiting',
          observation=CASE WHEN request->>'outcome'='budget-wait' THEN '{}'::jsonb ELSE '{\"question\":{\"id\":\"question-1\"}}'::jsonb END
          WHERE project='page-work-project'")
        .execute(&storage).await.unwrap();
    sqlx::query("INSERT INTO pika_implementation_task_answers(task_id,question_id,answer)
        SELECT id,'question-1','Already submitted' FROM pika_implementation_tasks WHERE request->>'outcome'='answer-pending'")
        .execute(&storage).await.unwrap();
    let inbox = call(
        &app,
        "GET",
        "/v1/tasks?issue_linked=true&needs_answer=true",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    let tasks = inbox["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 2);
    assert_eq!(tasks[0]["kind"], "implementation");
    assert_eq!(tasks[0]["outcome"], "has-question");
    assert_eq!(tasks[0]["issueTitle"], "Answer the executor");
    assert_eq!(tasks[1]["id"], "page-review-00");
    assert_eq!(tasks[1]["projectName"], "Task pages");
    assert!(tasks.iter().all(|task| task["needsAnswer"] == true));
    for query in [
        "/v1/tasks?project=page-project&after=page-hidden-review",
        "/v1/tasks?project=foreign-project&after=page-review-02",
        "/v1/tasks?project=page-project&issue=alternate&after=page-review-02",
    ] {
        call(
            &app,
            "GET",
            query,
            OTHER,
            Value::Null,
            StatusCode::NOT_FOUND,
        )
        .await;
    }
    std::fs::remove_dir_all(assets).unwrap();
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn review_questions_resume_once_with_durable_operator_answers() {
    use base64::{Engine, engine::general_purpose::STANDARD};

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let assets = env::temp_dir().join(format!("pika-review-questions-{}", std::process::id()));
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(
        assets.join("central.html"),
        "<title>Review questions</title>",
    )
    .unwrap();
    let config = r#"
[workflows.release]
coordinator = "orchestrator"
workers = [{ slot = "api", agent = "correctness" }]
concurrency = 1
aggregation = "review-findings"
"#;
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_review_swarm(config)
        .unwrap()
        .with_workspace_ui(&assets, OTHER)
        .unwrap();
    let app = service.router();
    call(
        &app,
        "PUT",
        "/v1/projects/releases",
        ADMIN,
        json!({"name":"Releases"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/projects/releases/issues/api",
        ADMIN,
        json!({"title":"Check API","description":"Check the client-facing behavior","criteria":"Verify compatibility with the declared client versions."}),
        StatusCode::CREATED,
    )
    .await;
    call(&app, "PUT", "/v1/admin/devices/review-worker", ADMIN,
        json!({"enrollment_token":GRANT,"projects":["releases"],"profiles":["orchestrator","correctness"],"capacity":1}),
        StatusCode::CREATED).await;
    call(
        &app,
        "POST",
        "/v1/devices/review-worker/enroll",
        GRANT,
        json!({"credential":DEVICE}),
        StatusCode::NO_CONTENT,
    )
    .await;

    let revision = "c".repeat(40);
    let request = |request_id: &str| {
        json!({"requestId":request_id,"project":"releases","issueId":"api",
        "outcome":"Review the compatibility change.","review":{"revision":revision,"workflow":"release",
        "patch":"diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+example\n"}})
    };
    let ask = json!({"type":"ask","question":"Which clients are in scope?","reason":"The public API contract differs for older clients."});
    let claim = "/v1/devices/review-worker/claim";
    let complete = "/v1/devices/review-worker/complete";
    let worker = |profile| json!({"worker":profile,"profiles":[profile],"capacity":1});
    let artifact = |assignment: &Value| -> Value {
        let content = assignment["job"]["input"]["artifact"]["content_base64"]
            .as_str()
            .unwrap();
        serde_json::from_slice(&STANDARD.decode(content).unwrap()).unwrap()
    };
    let output = |assignment: &Value, mut outcome: Value| {
        outcome["revision"] = json!(revision);
        outcome["artifactSha256"] = assignment["job"]["input"]["artifact"]["sha256"].clone();
        outcome["sessionId"] = json!("review-question-session");
        outcome["span"] =
            json!({"spanId":"5555555555555555","traceId":artifact(assignment)["traceId"]});
        json!({"key":assignment["key"],"result":{"state":"succeeded","output":outcome}})
    };
    let path = "/v1/tasks/task-clarify";
    let answers = format!("{path}/answer");
    let events = format!("{path}/events");
    let created = call(
        &app,
        "POST",
        "/v1/tasks",
        OTHER,
        request("clarify"),
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(created["state"], "queued");
    assert!(created["question"].is_null());
    let initial = call(&app, "GET", &events, OTHER, Value::Null, StatusCode::OK).await;
    let initial_cursor = initial["events"][0]["cursor"].as_i64().unwrap();
    service.advance_reviews().await.unwrap();
    let original = call(
        &app,
        "POST",
        claim,
        DEVICE,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(artifact(&original)["allowClarification"], true);
    call(
        &app,
        "POST",
        complete,
        DEVICE,
        output(&original, json!({"actions":[ask]})),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    service.advance_reviews().await.unwrap();
    let waiting = call(&app, "GET", path, OTHER, Value::Null, StatusCode::OK).await;
    assert_eq!(waiting["phase"], "waiting");
    assert_eq!(waiting["state"], "waiting");
    assert_eq!(
        waiting["question"],
        json!({"id":"question-1","question":ask["question"],"reason":ask["reason"]})
    );
    assert!(waiting["stages"].get("api").is_none());
    let waiting_events = call(
        &app,
        "GET",
        &format!("{events}?after={initial_cursor}"),
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    let [waiting_event] = waiting_events["events"].as_array().unwrap().as_slice() else {
        panic!("expected one waiting transition: {waiting_events}");
    };
    assert_eq!(waiting_event["state"], "waiting");
    assert!(waiting_event.get("question").is_none());
    let waiting_cursor = waiting_event["cursor"].as_i64().unwrap();
    let waiting_list = call(
        &app,
        "GET",
        "/v1/tasks?project=releases&state=waiting",
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(waiting_list["tasks"][0]["id"], created["id"]);
    drop(app);
    drop(service);

    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_workspace_ui(&assets, OTHER)
        .unwrap();
    let app = restarted.router();
    restarted.advance_reviews().await.unwrap();
    assert_eq!(
        call(&app, "GET", path, OTHER, Value::Null, StatusCode::OK).await,
        waiting
    );
    call(
        &app,
        "POST",
        claim,
        DEVICE,
        worker("correctness"),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "POST",
        claim,
        DEVICE,
        worker("orchestrator"),
        StatusCode::NO_CONTENT,
    )
    .await;
    let answer = "Check clients released this year only.";
    let submission = json!({"questionId":waiting["question"]["id"],"answer":answer});
    call(
        &app,
        "POST",
        &answers,
        DEVICE,
        submission.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "POST",
        &answers,
        OTHER,
        json!({"questionId":"question-999","answer":answer}),
        StatusCode::CONFLICT,
    )
    .await;
    let (accepted, replayed) = tokio::join!(
        call(
            &app,
            "POST",
            &answers,
            OTHER,
            submission.clone(),
            StatusCode::ACCEPTED
        ),
        call(
            &app,
            "POST",
            &answers,
            OTHER,
            submission.clone(),
            StatusCode::ACCEPTED
        ),
    );
    assert_eq!(accepted["id"], created["id"]);
    assert_eq!(accepted["phase"], "planning");
    assert!(accepted["question"].is_null());
    assert_eq!(accepted["clarifications"], replayed["clarifications"]);
    assert_eq!(accepted["clarifications"].as_array().unwrap().len(), 1);
    assert_eq!(accepted["clarifications"][0]["answer"], answer);
    call(
        &app,
        "POST",
        &answers,
        OTHER,
        json!({"questionId":"question-1","answer":"Different answer"}),
        StatusCode::CONFLICT,
    )
    .await;
    let resumed_events = call(
        &app,
        "GET",
        &format!("{events}?after={waiting_cursor}"),
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(resumed_events["events"].as_array().unwrap().len(), 1);
    assert_eq!(resumed_events["events"][0]["phase"], "planning");
    restarted.advance_reviews().await.unwrap();
    restarted.advance_reviews().await.unwrap();
    let resumed = call(
        &app,
        "POST",
        claim,
        DEVICE,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    assert_ne!(original["job"]["id"], resumed["job"]["id"]);
    assert!(
        resumed["job"]["id"].as_str().unwrap().ends_with("plan.r1"),
        "{resumed}"
    );
    let prompt = artifact(&resumed)["prompt"].as_str().unwrap().to_owned();
    assert!(prompt.contains(answer), "{prompt}");
    assert!(
        prompt.contains(ask["question"].as_str().unwrap()),
        "{prompt}"
    );
    call(
        &app,
        "PUT",
        "/v1/admin/model-rates",
        ADMIN,
        json!({"provider":"review-fixture","model":"model","version":"v1",
            "nanoUsdPerToken":{"input":10,"output":20,"cacheRead":0,"cacheWrite":0}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let metering = "/v1/devices/review-worker/projects/releases/model-requests/resumed-planner";
    let tokens = json!({"input":1,"output":1,"cacheRead":0,"cacheWrite":0});
    call(
        &app,
        "PUT",
        &format!("{metering}/reservation"),
        DEVICE,
        json!({"key":resumed["key"],"run":created["id"],"provider":"review-fixture",
            "model":"model","version":"v1","estimate":tokens}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("{metering}/settlement"),
        DEVICE,
        json!({"key":resumed["key"],"usage":tokens}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "POST",
        claim,
        DEVICE,
        worker("correctness"),
        StatusCode::NO_CONTENT,
    )
    .await;
    let plan = json!({"type":"swarm","workflow":"release","workers":[review_brief("api", "Check compatible clients.")]});
    call(
        &app,
        "POST",
        complete,
        DEVICE,
        output(&resumed, json!({"actions":[plan]})),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let reviewer = call(
        &app,
        "POST",
        claim,
        DEVICE,
        worker("correctness"),
        StatusCode::OK,
    )
    .await;
    assert!(
        artifact(&reviewer)["prompt"]
            .as_str()
            .unwrap()
            .contains(answer)
    );
    let finding = json!({"file":"a","line":1,"evidence":"example","message":"Check the updated contract.","severity":"warning"});
    call(
        &app,
        "POST",
        complete,
        DEVICE,
        output(
            &reviewer,
            json!({"report":{"profile":"correctness","evidence":[],"findings":[finding]}}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let synthesis = call(
        &app,
        "POST",
        claim,
        DEVICE,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    call(
        &app,
        "POST",
        complete,
        DEVICE,
        output(
            &synthesis,
            json!({"actions":[{"type":"finalize","findings":[finding]}]}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let finished = call(&app, "GET", path, OTHER, Value::Null, StatusCode::OK).await;
    assert_eq!(finished["id"], created["id"]);
    assert_eq!(finished["phase"], "completed");
    assert_eq!(finished["findings"], json!([finding]));
    assert!(finished["question"].is_null());
    assert_eq!(finished["clarifications"], accepted["clarifications"]);
    let budget = call(
        &app,
        "GET",
        "/v1/projects/releases/budget?run=task-clarify",
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(budget["usage"]["estimatedCostNanoUsd"], "30");
    assert_eq!(
        call(
            &app,
            "POST",
            &answers,
            OTHER,
            submission,
            StatusCode::ACCEPTED
        )
        .await["phase"],
        "completed"
    );

    let restarted = restarted.with_review_swarm(config).unwrap();
    let app = restarted.router();
    for (request_id, actions, phase) in [
        ("cancel-waiting", json!([ask]), "waiting"),
        ("mixed-plan", json!([ask, plan]), "failed"),
    ] {
        let created = call(
            &app,
            "POST",
            "/v1/tasks",
            OTHER,
            request(request_id),
            StatusCode::ACCEPTED,
        )
        .await;
        let path = format!("/v1/tasks/{}", created["id"].as_str().unwrap());
        restarted.advance_reviews().await.unwrap();
        let planner = call(
            &app,
            "POST",
            claim,
            DEVICE,
            worker("orchestrator"),
            StatusCode::OK,
        )
        .await;
        assert!(
            planner["job"]["id"].as_str().unwrap().ends_with("plan"),
            "{planner}"
        );
        call(
            &app,
            "POST",
            complete,
            DEVICE,
            output(&planner, json!({"actions":actions})),
            StatusCode::NO_CONTENT,
        )
        .await;
        restarted.advance_reviews().await.unwrap();
        assert_eq!(
            call(&app, "GET", &path, OTHER, Value::Null, StatusCode::OK).await["phase"],
            phase
        );
        if phase == "waiting" {
            call(
                &app,
                "POST",
                &format!("{path}/cancel"),
                OTHER,
                Value::Null,
                StatusCode::ACCEPTED,
            )
            .await;
            restarted.advance_reviews().await.unwrap();
            let cancelled = call(&app, "GET", &path, OTHER, Value::Null, StatusCode::OK).await;
            assert_eq!(cancelled["phase"], "cancelled");
            assert!(cancelled["question"].is_null());
            call(
                &app,
                "POST",
                &format!("{path}/answer"),
                OTHER,
                json!({"questionId":"question-1","answer":answer}),
                StatusCode::CONFLICT,
            )
            .await;
        }
        call(
            &app,
            "POST",
            claim,
            DEVICE,
            worker("correctness"),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    std::fs::remove_dir_all(assets).unwrap();
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn review_outbox_commits_before_publish_and_recovers_without_duplicate_jobs() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use pika_pi_queue::{Job, PgQueue, Queue};
    use sqlx::types::Json as DbJson;

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_review_swarm(
            r#"
[workflows.outbox-review]
coordinator = "orchestrator"
workers = [{ slot = "behavior", agent = "correctness" }, { slot = "regression", agent = "tests" }]
concurrency = 1
aggregation = "review-findings"
"#,
        )
        .unwrap();
    let app = service.router();
    let database = sqlx::PgPool::connect(&url).await.unwrap();
    call(
        &app,
        "PUT",
        "/v1/projects/outbox-project",
        ADMIN,
        json!({"name":"Outbox project"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/admin/devices/outbox-device",
        ADMIN,
        json!({"enrollment_token":GRANT,"projects":["outbox-project"],
            "profiles":["orchestrator","correctness","tests"],"capacity":2}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/devices/outbox-device/enroll",
        GRANT,
        json!({"credential":DEVICE}),
        StatusCode::NO_CONTENT,
    )
    .await;

    let revision = "a".repeat(40);
    let criterion = "The status is explicit.";
    let submitted = call(&app, "POST", "/v1/tasks", ADMIN, json!({
        "requestId":"outbox","project":"outbox-project","outcome":"Review the status change.",
        "criteria":[criterion],"review":{"workflow":"outbox-review","revision":revision,
            "patch":"diff --git a/status b/status\n--- a/status\n+++ b/status\n@@ -1 +1 @@\n-old\n+new\n"}
        }), StatusCode::ACCEPTED).await;
    let id = submitted["id"].as_str().unwrap();
    let status_path = format!("/v1/tasks/{id}");
    let dispatches = async || -> Vec<(String, DbJson<Job>)> {
        sqlx::query_as(
            "SELECT job_id, job FROM pika_review_dispatches WHERE workflow_id=$1 ORDER BY position",
        )
        .bind(id)
        .fetch_all(&database)
        .await
        .unwrap()
    };
    let claim = async |app: &Router, profile: &str, status: StatusCode| {
        call(
            app,
            "POST",
            "/v1/devices/outbox-device/claim",
            DEVICE,
            json!({"worker":profile,"profiles":[profile],"capacity":2}),
            status,
        )
        .await
    };
    let finish = async |app: &Router, assignment: &Value, mut output: Value| {
        let artifact = &assignment["job"]["input"]["artifact"];
        let bytes = STANDARD
            .decode(artifact["content_base64"].as_str().unwrap())
            .unwrap();
        let request: Value = serde_json::from_slice(&bytes).unwrap();
        output["revision"] = json!(revision);
        output["sessionId"] = json!("outbox-session");
        output["artifactSha256"] = artifact["sha256"].clone();
        output["span"] = json!({"spanId":"eeeeeeeeeeeeeeee","traceId":request["traceId"]});
        call(
            app,
            "POST",
            "/v1/devices/outbox-device/complete",
            DEVICE,
            json!({"key":assignment["key"],"result":{"state":"succeeded","output":output}}),
            StatusCode::NO_CONTENT,
        )
        .await
    };

    service.advance_reviews().await.unwrap();
    let planner = claim(&app, "orchestrator", StatusCode::OK).await;
    finish(&app, &planner, json!({"actions":[{"type":"swarm","workflow":"outbox-review","workers":[
        review_brief("behavior", "Review behavior."), review_brief("regression", "Review regression coverage.")
    ]}]})).await;
    sqlx::raw_sql(
        "CREATE FUNCTION reject_outbox_workflow_update() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            RAISE EXCEPTION 'test reviewing transition unavailable';
        END;
        $$;
        CREATE TRIGGER reject_outbox_workflow_update BEFORE UPDATE ON pika_review_workflows
            FOR EACH ROW WHEN (OLD.phase = 'planning' AND NEW.phase = 'reviewing')
            EXECUTE FUNCTION reject_outbox_workflow_update();",
    )
    .execute(&database)
    .await
    .unwrap();
    let _ = service.advance_reviews().await;
    let review = call(
        &app,
        "GET",
        &status_path,
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(review["phase"], "planning", "{review}");
    assert!(review["effectiveCriteria"].is_null());
    assert!(dispatches().await.is_empty());
    claim(&app, "correctness", StatusCode::NO_CONTENT).await;
    claim(&app, "tests", StatusCode::NO_CONTENT).await;

    sqlx::raw_sql("DROP TRIGGER reject_outbox_workflow_update ON pika_review_workflows;
        CREATE FUNCTION reject_outbox_worker_publish() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            RAISE EXCEPTION 'test queue publication unavailable';
        END;
        $$;
        CREATE TRIGGER reject_outbox_worker_publish BEFORE INSERT ON pika_queue_jobs
            FOR EACH ROW WHEN (NEW.project = 'outbox-project' AND NEW.profile IN ('correctness','tests'))
            EXECUTE FUNCTION reject_outbox_worker_publish();")
        .execute(&database).await.unwrap();
    let _ = service.advance_reviews().await;
    let review = call(
        &app,
        "GET",
        &status_path,
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(review["phase"], "reviewing", "{review}");
    assert_eq!(
        review["effectiveCriteria"],
        json!([{"id":"criterion-1","criterion":criterion}])
    );

    let pending = dispatches().await;
    let [(first_id, DbJson(first))] = pending.as_slice() else {
        panic!("expected one pending dispatch at concurrency one, got {pending:?}");
    };
    assert_eq!(first.profile, "correctness");
    assert_eq!(first_id, &first.id);
    let queue = PgQueue::connect(&url).await.unwrap();
    assert!(queue.inspect(&first.id).await.unwrap().is_none());
    claim(&app, "correctness", StatusCode::NO_CONTENT).await;
    claim(&app, "tests", StatusCode::NO_CONTENT).await;
    drop(app);
    drop(service);

    sqlx::query("ALTER TABLE pika_queue_jobs DISABLE TRIGGER reject_outbox_worker_publish")
        .execute(&database)
        .await
        .unwrap();
    sqlx::raw_sql(
        "CREATE FUNCTION reject_outbox_acknowledgement() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            RAISE EXCEPTION 'test queue acknowledgement unavailable';
        END;
        $$;
        CREATE TRIGGER reject_outbox_acknowledgement BEFORE DELETE ON pika_review_dispatches
            FOR EACH ROW WHEN (OLD.job->>'profile' = 'correctness')
            EXECUTE FUNCTION reject_outbox_acknowledgement();",
    )
    .execute(&database)
    .await
    .unwrap();
    sqlx::query("UPDATE pika_review_dispatches SET retry_at='-infinity' WHERE job_id=$1")
        .bind(&first.id)
        .execute(&database)
        .await
        .unwrap();
    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let _ = restarted.advance_reviews().await;
    let published = queue.inspect(&first.id).await.unwrap().unwrap();
    assert_eq!(&published.job, first);
    assert_eq!(dispatches().await.len(), 1);
    drop(restarted);

    sqlx::query("DROP TRIGGER reject_outbox_acknowledgement ON pika_review_dispatches")
        .execute(&database)
        .await
        .unwrap();
    sqlx::query("UPDATE pika_review_dispatches SET retry_at='-infinity' WHERE job_id=$1")
        .bind(&first.id)
        .execute(&database)
        .await
        .unwrap();
    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = restarted.router();
    restarted.advance_reviews().await.unwrap();
    assert!(dispatches().await.is_empty());
    let queued_events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pika_queue_events WHERE job_id=$1 AND kind='queued'",
    )
    .bind(&first.id)
    .fetch_one(&database)
    .await
    .unwrap();
    assert_eq!(queued_events, 1);
    claim(&app, "tests", StatusCode::NO_CONTENT).await;
    let worker = claim(&app, "correctness", StatusCode::OK).await;
    assert_eq!(worker["job"]["id"], first.id);
    claim(&app, "correctness", StatusCode::NO_CONTENT).await;
    finish(
        &app,
        &worker,
        json!({"report":{"profile":"correctness","evidence":[],"findings":[]}}),
    )
    .await;

    sqlx::query("ALTER TABLE pika_queue_jobs ENABLE TRIGGER reject_outbox_worker_publish")
        .execute(&database)
        .await
        .unwrap();
    let _ = restarted.advance_reviews().await;
    let pending = dispatches().await;
    let [(unpublished, DbJson(second))] = pending.as_slice() else {
        panic!("expected the remaining review dispatch, got {pending:?}");
    };
    assert_eq!(second.profile, "tests");
    assert!(queue.inspect(unpublished).await.unwrap().is_none());
    call(
        &app,
        "POST",
        &format!("{status_path}/cancel"),
        ADMIN,
        Value::Null,
        StatusCode::ACCEPTED,
    )
    .await;
    assert!(dispatches().await.is_empty());
    sqlx::query("ALTER TABLE pika_queue_jobs DISABLE TRIGGER reject_outbox_worker_publish")
        .execute(&database)
        .await
        .unwrap();
    restarted.advance_reviews().await.unwrap();
    assert!(queue.inspect(unpublished).await.unwrap().is_none());
    claim(&app, "tests", StatusCode::NO_CONTENT).await;
    let review = call(
        &app,
        "GET",
        &status_path,
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(review["phase"], "cancelled", "{review}");
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn grounded_synthesis_preserves_evidence_and_keeps_existing_reviews_compatible() {
    use review_session_helpers::{SessionDevice, artifact_input, completion};

    const PROJECT: &str = "grounded-synthesis-project";
    const WORKFLOW: &str = "grounded";
    const CAPABILITY: &str = "review.grounded-synthesis";
    const REVIEWER: SessionDevice = SessionDevice {
        id: "grounded-synthesis-device",
        token: DEVICE,
    };
    const SWARM: &str = r#"
[workflows.grounded]
coordinator = "orchestrator"
workers = [{ slot = "api", agent = "correctness" }, { slot = "coverage", agent = "tests" }, { slot = "unavailable", agent = "correctness" }]
concurrency = 3
aggregation = "review-findings"
"#;
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let open = async |grounded: bool| {
        let config = if grounded {
            format!("{SWARM}\ngroundedSynthesis = true")
        } else {
            SWARM.to_owned()
        };
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .with_review_swarm(&config)
            .unwrap()
    };
    let service = open(false).await;
    let app = service.router();
    call(
        &app,
        "PUT",
        &format!("/v1/projects/{PROJECT}"),
        ADMIN,
        json!({"name":"Grounded synthesis"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        &format!("/v1/admin/devices/{}", REVIEWER.id),
        ADMIN,
        json!({"enrollment_token":GRANT,"projects":[PROJECT],
               "profiles":["orchestrator","correctness","tests"],"capacity":3}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "POST",
        &format!("/v1/devices/{}/enroll", REVIEWER.id),
        GRANT,
        json!({"credential":REVIEWER.token}),
        StatusCode::NO_CONTENT,
    )
    .await;

    let submit = async |app: &Router, request_id: &str| {
        call(
            app, "POST", "/v1/tasks", ADMIN,
            json!({
                "requestId":request_id,"project":PROJECT,"outcome":"Review the configured limit.",
                "criteria":["The fallback is explicit.","Existing clients use the new setting."],
                "review":{"workflow":WORKFLOW,"revision":"d".repeat(40),
                    "patch":"diff --git a/limits.txt b/limits.txt\n--- a/limits.txt\n+++ b/limits.txt\n@@ -1,2 +1,2 @@\n-limit = 100\n-retry = 0\n+limit = 42\n+retry = 3\n"}
            }),
            StatusCode::ACCEPTED,
        ).await;
    };
    let claim = async |app: &Router,
                       (worker, profile): (&str, &str),
                       capabilities: &[&str],
                       status| {
        REVIEWER.request(
            app, "POST", "claim",
            json!({"worker":worker,"profiles":[profile],"capacity":3,"profile_capabilities":{profile:capabilities}}),
            status,
        ).await
    };
    let finish = async |app: &Router, assignment: &Value, result: Value| {
        REVIEWER
            .request(
                app,
                "POST",
                "complete",
                completion(assignment, "grounded-fixture", result),
                StatusCode::NO_CONTENT,
            )
            .await;
    };
    let read = async |app: &Router, request_id: &str| {
        call(
            app,
            "GET",
            &format!("/v1/tasks/task-{request_id}"),
            ADMIN,
            Value::Null,
            StatusCode::OK,
        )
        .await
    };
    let warning = json!({"file":"limits.txt","line":1,"evidence":"limit = 42","severity":"warning",
                         "message":"Check whether 42 preserves the default."});
    let error = json!({"file":"limits.txt","line":1,"evidence":"limit = 42","severity":"error",
                       "message":"This default excludes previously allowed input."});
    let retry = json!({"file":"limits.txt","line":2,"evidence":"retry = 3","severity":"info",
                       "message":"Retries now occur automatically."});
    submit(&app, "synthesis-legacy").await;
    service.advance_reviews().await.unwrap();
    drop(app);
    drop(service);
    let service = open(true).await;
    let app = service.router();

    let to_synthesis = async |grounded: bool| {
        service.advance_reviews().await.unwrap();
        let plan = claim(&app, ("lead", "orchestrator"), &[], StatusCode::OK).await;
        finish(
            &app,
            &plan,
            json!({"actions":[{"type":"swarm","workflow":WORKFLOW,"workers":[
                review_brief("api","Verify the API behavior."),
                review_brief("coverage","Check the boundary coverage."),
                review_brief("unavailable","Check deployed configuration."),
            ]}]}),
        )
        .await;
        service.advance_reviews().await.unwrap();

        let first = claim(&app, ("api-reviewer", "correctness"), &[], StatusCode::OK).await;
        let second = claim(&app, ("other-reviewer", "correctness"), &[], StatusCode::OK).await;
        let (api, unavailable) = if first["key"]["job"].as_str().unwrap().ends_with("api") {
            (first, second)
        } else {
            (second, first)
        };
        assert!(api["key"]["job"].as_str().unwrap().ends_with("api"));
        assert!(
            unavailable["key"]["job"]
                .as_str()
                .unwrap()
                .ends_with("unavailable")
        );
        let coverage = claim(&app, ("coverage-reviewer", "tests"), &[], StatusCode::OK).await;
        finish(&app, &api, json!({"report":{
            "profile":"correctness","evidence":[],"findings":[warning,retry],
            "assessments":[{"criterionId":"criterion-1","status":"passed","reason":"The fallback is configured.",
                "evidence":{"file":"limits.txt","line":1,"excerpt":"limit = 42"}}],
        }})).await;
        finish(
            &app,
            &coverage,
            json!({"report":{"profile":"tests","evidence":[],"findings":[error]}}),
        )
        .await;
        REVIEWER.request(
            &app, "POST", "complete",
            json!({"key":unavailable["key"],"result":{"state":"failed","output":{"reason":"sandbox_command_failed"}}}),
            StatusCode::NO_CONTENT,
        ).await;
        service.advance_reviews().await.unwrap();
        if grounded {
            claim(&app, ("lead", "orchestrator"), &[], StatusCode::NO_CONTENT).await;
            claim(
                &app,
                ("lead", "orchestrator"),
                &[CAPABILITY],
                StatusCode::OK,
            )
            .await
        } else {
            claim(&app, ("lead", "orchestrator"), &[], StatusCode::OK).await
        }
    };

    let legacy = to_synthesis(false).await;
    assert!(artifact_input(&legacy).get("groundedSynthesis").is_none());
    finish(
        &app,
        &legacy,
        json!({"actions":[{"type":"finalize","findings":[warning,retry,error]}]}),
    )
    .await;
    service.advance_reviews().await.unwrap();
    let result = read(&app, "synthesis-legacy").await;
    assert_eq!(result["phase"], "partial");
    assert_eq!(result["findings"], json!([warning, retry, error]));
    assert!(result["synthesisSummary"].is_null());

    let api = json!({"slot":"api","index":0});
    let different_anchor = json!({"slot":"api","index":1});
    let coverage = json!({"slot":"coverage","index":0});
    let disagreement = "The API reviewer treated the limit change as a warning, while the coverage reviewer reproduced a rejected input.";
    let action = json!({
        "type":"finalize",
        "evidenceGroups":[
            {"canonical":coverage,"evidence":[api,coverage],"disagreementReason":disagreement},
            {"canonical":different_anchor,"evidence":[different_anchor]},
        ],
        "limitations":[
            {"kind":"failed_slot","id":"unavailable","reason":"The deployed configuration could not be examined."},
            {"kind":"unverified_criterion","id":"criterion-2","reason":"No existing client was exercised."},
        ],
    });

    submit(&app, "synthesis-grounded").await;
    let grounded = to_synthesis(true).await;
    let input = artifact_input(&grounded);
    assert_eq!(input["groundedSynthesis"], true);
    assert_eq!(
        input["synthesisEvidence"],
        json!([
            {"slot":"api","index":0,"finding":warning},
            {"slot":"api","index":1,"finding":retry},
            {"slot":"coverage","index":0,"finding":error},
        ])
    );
    assert_eq!(
        input["limitationsRequired"],
        json!([
            {"kind":"failed_slot","id":"unavailable"},
            {"kind":"unverified_criterion","id":"criterion-2"},
        ])
    );
    finish(&app, &grounded, json!({"actions":[action]})).await;
    service.advance_reviews().await.unwrap();
    let result = read(&app, "synthesis-grounded").await;
    assert_eq!(result["phase"], "partial");
    assert_eq!(result["findings"], json!([error, retry]));
    let summary = &result["synthesisSummary"];
    assert_eq!(summary["evidenceGroups"], action["evidenceGroups"]);
    assert_eq!(summary["limitations"], action["limitations"]);
    assert_eq!(result["criterionResults"][0]["status"], "passed");
    assert_eq!(result["criterionResults"][1]["status"], "unverified");

    for mutation in [
        "unknown-reference",
        "dropped-evidence",
        "duplicate-evidence",
        "mixed-anchors",
        "missing-disagreement",
        "missing-limitation",
        "criterion-upgrade",
    ] {
        submit(&app, mutation).await;
        let assignment = to_synthesis(true).await;
        let mut invalid = action.clone();
        match mutation {
            "unknown-reference" => invalid["evidenceGroups"][0]["evidence"][0]["index"] = json!(5),
            "dropped-evidence" => invalid["evidenceGroups"][0]["evidence"] = json!([coverage]),
            "duplicate-evidence" => {
                invalid["evidenceGroups"][0]["evidence"] = json!([api, api, coverage])
            }
            "mixed-anchors" => {
                invalid["evidenceGroups"][0]["evidence"] = json!([api, coverage, different_anchor]);
                invalid["evidenceGroups"].as_array_mut().unwrap().pop();
            }
            "missing-disagreement" => {
                invalid["evidenceGroups"][0]
                    .as_object_mut()
                    .unwrap()
                    .remove("disagreementReason");
            }
            "missing-limitation" => {
                invalid["limitations"].as_array_mut().unwrap().pop();
            }
            "criterion-upgrade" => {
                invalid["criterionResults"] = json!([{"id":"criterion-2","status":"passed"}])
            }
            _ => unreachable!(),
        }
        finish(&app, &assignment, json!({"actions":[invalid]})).await;
        service.advance_reviews().await.unwrap();
        let rejected = read(&app, mutation).await;
        assert_eq!(rejected["phase"], "failed", "{mutation}: {rejected}");
        assert!(rejected["findings"].is_null(), "{mutation}: {rejected}");
        assert!(
            rejected["synthesisSummary"].is_null(),
            "{mutation}: {rejected}"
        );
    }
    drop(app);
    drop(service);
    let service = open(false).await;
    assert_eq!(read(&service.router(), "synthesis-grounded").await, result);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn review_criteria_require_grounded_evidence_and_survive_restart() {
    use base64::{Engine, engine::general_purpose::STANDARD};

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let config = r#"
[workflows.criteria-check]
coordinator = "orchestrator"
workers = [{ slot = "behavior", agent = "correctness" }, { slot = "regression", agent = "tests" }]
concurrency = 2
aggregation = "review-findings"
"#;
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_review_swarm(config)
        .unwrap();
    let app = service.router();
    call(
        &app,
        "PUT",
        "/v1/projects/criteria-project",
        ADMIN,
        json!({"name":"Criteria project"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/admin/devices/criteria-device",
        ADMIN,
        json!({"enrollment_token":GRANT,"projects":["criteria-project"],
            "profiles":["orchestrator","correctness","tests"],"capacity":2}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/devices/criteria-device/enroll",
        GRANT,
        json!({"credential":DEVICE}),
        StatusCode::NO_CONTENT,
    )
    .await;

    let revision = "a".repeat(40);
    let claim = |profile: &str| {
        call(
            &app,
            "POST",
            "/v1/devices/criteria-device/claim",
            DEVICE,
            json!({"worker":profile,"profiles":[profile],"capacity":2}),
            StatusCode::OK,
        )
    };
    let artifact = |assignment: &Value| -> Value {
        let content = assignment["job"]["input"]["artifact"]["content_base64"]
            .as_str()
            .unwrap();
        serde_json::from_slice(&STANDARD.decode(content).unwrap()).unwrap()
    };
    let complete = |assignment: &Value, mut output: Value| {
        output["revision"] = json!(revision);
        output["artifactSha256"] = assignment["job"]["input"]["artifact"]["sha256"].clone();
        output["sessionId"] = json!("criteria-session");
        output["span"] =
            json!({"spanId":"5555555555555555","traceId":artifact(assignment)["traceId"]});
        call(
            &app,
            "POST",
            "/v1/devices/criteria-device/complete",
            DEVICE,
            json!({"key":assignment["key"],"result":{"state":"succeeded","output":output}}),
            StatusCode::NO_CONTENT,
        )
    };
    let labels = [
        "The new status is explicit.",
        "The new status matches the former spelling.",
        "The change preserves the documented status contract.",
        "The status is covered by a new test.",
        "The client has been tested.",
    ];
    let criteria: Vec<Value> = labels
        .iter()
        .enumerate()
        .map(|(index, criterion)| json!({"id":format!("criterion-{}", index + 1),"criterion":criterion}))
        .collect();
    let finding = json!({"file":"result.txt","line":1,"evidence":"new status","message":"Check the client status spelling.","severity":"warning"});
    let assess = |index: usize, status: &str, reason: &str, evidence: Option<Value>| {
        let mut assessment =
            json!({"criterionId":criteria[index]["id"],"status":status,"reason":reason});
        if let Some(evidence) = evidence {
            assessment["evidence"] = evidence;
        }
        assessment
    };
    let before = json!({"file":"result.txt","line":1,"excerpt":"old status"});
    let after = json!({"file":"result.txt","line":1,"excerpt":"new status"});
    let context = json!({"file":"result.txt","line":2,"excerpt":"unchanged test"});
    let mut summaries = Vec::new();
    for (request_id, proposed) in [("provided-criteria", false), ("proposed-criteria", true)] {
        let mut request = json!({"requestId":request_id,"project":"criteria-project",
            "outcome":"Review the result change.","review":{"revision":revision,"workflow":"criteria-check",
            "patch":"diff --git a/result.txt b/result.txt\n--- a/result.txt\n+++ b/result.txt\n@@ -1,2 +1,2 @@\n-old status\n+new status\n unchanged test\n"}});
        if !proposed {
            request["criteria"] = json!(labels);
        }
        let submitted = call(
            &app,
            "POST",
            "/v1/tasks",
            ADMIN,
            request,
            StatusCode::ACCEPTED,
        )
        .await;
        let path = format!("/v1/tasks/{}", submitted["id"].as_str().unwrap());
        service.advance_reviews().await.unwrap();
        let planner = claim("orchestrator").await;
        assert_eq!(artifact(&planner)["proposeCriteria"] == true, proposed);
        let mut action = json!({"type":"swarm","workflow":"criteria-check","workers":[
            review_brief("behavior", "Review the behavior contract."),
            review_brief("regression", "Review regression coverage.")
        ]});
        if proposed {
            action["proposedCriteria"] = json!(labels);
        }
        complete(&planner, json!({"actions":[action]})).await;
        service.advance_reviews().await.unwrap();
        let behavior = claim("correctness").await;
        let regression = claim("tests").await;
        for assignment in [&behavior, &regression] {
            assert_eq!(artifact(assignment)["criteria"], json!(criteria));
        }
        complete(&behavior, json!({"report":{
            "profile":"correctness","evidence":[],"findings":[finding],
            "assessments":[
                assess(0,"passed","The new status is explicit.",Some(after.clone())),
                assess(1,"failed","The new status differs from the original spelling.",Some(before.clone())),
                assess(2,"passed","The new status matches the documented contract.",Some(after.clone())),
                assess(3,"passed","The changed code contains a new test.",Some(context.clone())),
                assess(4,"passed","The client was tested.",None)
            ]
        }})).await;
        let unverified_reason = "Client tests are outside the read-only review scope.";
        complete(&regression, json!({"report":{
            "profile":"tests","evidence":[],"findings":[],
            "assessments":[
                assess(2,"failed","The new status changes the documented contract.",Some(after.clone())),
                assess(3,"passed","The change has a test.",Some(json!({"file":"result.txt","line":1,"excerpt":"fabricated test"}))),
                assess(4,"unverified",unverified_reason,None)
            ]
        }})).await;
        service.advance_reviews().await.unwrap();
        let synthesis = claim("orchestrator").await;
        let pending = call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
        assert_eq!(pending["phase"], "synthesizing");
        assert_eq!(pending["effectiveCriteria"], json!(criteria));
        assert_eq!(
            pending["criteria"],
            if proposed { json!([]) } else { json!(labels) }
        );
        assert!(pending["criterionResults"].is_null());
        let input = artifact(&synthesis);
        let actual = input["criterionResults"].as_array().unwrap();
        assert_eq!(actual.len(), criteria.len());
        for ((result, criterion), expected) in actual.iter().zip(&criteria).zip([
            "passed",
            "failed",
            "unverified",
            "unverified",
            "unverified",
        ]) {
            assert_eq!(result["id"], criterion["id"]);
            assert_eq!(result["criterion"], criterion["criterion"]);
            assert_eq!(result["status"], expected, "{result}");
            assert!(!result["reason"].as_str().unwrap().trim().is_empty());
        }
        assert_eq!(
            actual[0]["evidence"],
            json!([{"slot":"behavior","file":"result.txt","line":1,"excerpt":"new status"}])
        );
        assert_eq!(
            actual[1]["evidence"],
            json!([{"slot":"behavior","file":"result.txt","line":1,"excerpt":"old status"}])
        );
        assert_eq!(
            actual[2]["evidence"],
            json!([
                {"slot":"behavior","file":"result.txt","line":1,"excerpt":"new status"},
                {"slot":"regression","file":"result.txt","line":1,"excerpt":"new status"}
            ])
        );
        assert_eq!(actual[3]["evidence"], json!([]));
        assert_eq!(actual[4]["evidence"], json!([]));
        assert_eq!(actual[4]["reason"], unverified_reason);
        complete(
            &synthesis,
            json!({"actions":[{"type":"finalize","findings":[finding]}]}),
        )
        .await;
        service.advance_reviews().await.unwrap();
        let finished = call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
        assert_eq!(finished["phase"], "completed", "{finished}");
        assert_eq!(finished["findings"], json!([finding]));
        assert_eq!(finished["criterionResults"], input["criterionResults"]);
        summaries.push((path, finished["criterionResults"].clone()));
    }

    drop(app);
    drop(service);
    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    for (path, summary) in summaries {
        let result = call(&restarted, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
        assert_eq!(result["phase"], "completed");
        assert_eq!(result["effectiveCriteria"], json!(criteria));
        assert_eq!(result["criterionResults"], summary);
    }
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn review_wait_reports_matching_workers_without_free_device_slots() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await.unwrap().with_execution_concurrency(1).unwrap();
    let app = service.router();
    for project in ["review-project", "other-project"] {
        call(&app, "PUT", &format!("/v1/projects/{project}"), ADMIN,
            json!({"name":project}), StatusCode::CREATED).await;
    }
    let device = "/v1/devices/shared-worker";
    let claim = format!("{device}/claim");
    call(&app, "PUT", "/v1/admin/devices/shared-worker", ADMIN, json!({
        "enrollment_token":GRANT,"projects":["review-project","other-project"],
        "profiles":["orchestrator","tests"],"capacity":3,
    }), StatusCode::CREATED).await;
    call(&app, "POST", &format!("{device}/enroll"), GRANT,
        json!({"credential":DEVICE}), StatusCode::NO_CONTENT).await;
    call(&app, "POST", "/v1/jobs", ADMIN, json!({
        "id":"unrelated-lease","project":"other-project","profile":"tests","input":{},"max_attempts":1,
    }), StatusCode::CREATED).await;
    call(&app, "POST", &claim, DEVICE, json!({
        "worker":"unrelated","profiles":["tests"],"capacity":1,
    }), StatusCode::OK).await;
    for review in ["busy-review", "second-review"] {
        call(&app, "POST", "/v1/reviews", ADMIN, json!({
            "id":review,"project":"review-project","revision":"d".repeat(40),
            "patch":"diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n",
            "prompt":"Review a change while compatible workers are busy.",
        }), StatusCode::CREATED).await;
    }
    service.advance_reviews().await.unwrap();
    let organizer = json!({"worker":"organizer","profiles":["orchestrator"],"capacity":1,
        "profile_capabilities":{"orchestrator":["model.broker"]}});
    call(&app, "POST", &claim, DEVICE, organizer.clone(), StatusCode::NO_CONTENT).await;
    let read = async |review| {
        call(&app, "GET", &format!("/v1/reviews/{review}"), ADMIN, Value::Null, StatusCode::OK)
            .await["stages"]["plan"]["workerWait"]["state"].clone()
    };
    assert_eq!(read("busy-review").await, "matching_workers_busy");
    let mut larger_capacity = organizer;
    larger_capacity["capacity"] = json!(2);
    call(&app, "POST", &claim, DEVICE, larger_capacity.clone(), StatusCode::NO_CONTENT).await;
    assert_eq!(read("busy-review").await, "central_capacity");
    call(&app, "POST", "/v1/jobs/unrelated-lease/cancel", ADMIN, Value::Null, StatusCode::NO_CONTENT).await;
    assert_eq!(read("busy-review").await, "awaiting_claim");
    let check = format!("{device}/setup-status");
    call(&app, "POST", &check, DEVICE,
        json!({"kind":"provider_check","outcome":"failed","reason":"credentials"}), StatusCode::NO_CONTENT).await;
    let mixed = json!({"worker":"organizer","profiles":["orchestrator","tests"],"capacity":2,
        "profile_capabilities":{"orchestrator":["model.broker"]}});
    call(&app, "POST", &claim, DEVICE, mixed.clone(), StatusCode::NO_CONTENT).await;
    assert_eq!(read("busy-review").await, "model_check_failed");
    let coverage = "/v1/projects/review-project/review-workflows/review/coverage";
    let held = call(&app, "GET", coverage, ADMIN, Value::Null, StatusCode::OK).await;
    assert!(held["missing"].as_array().unwrap().iter().any(|stage|
        stage["stage"] == "plan" && stage["modelCheckFailed"] == true));
    call(&app, "POST", "/v1/jobs", ADMIN, json!({
        "id":"model-independent","project":"other-project","profile":"tests","input":{},"max_attempts":1,
    }), StatusCode::CREATED).await;
    let independent = call(&app, "POST", &claim, DEVICE, mixed, StatusCode::OK).await;
    assert_eq!(independent["job"]["id"], "model-independent");
    call(&app, "POST", "/v1/jobs/model-independent/cancel", ADMIN, Value::Null, StatusCode::NO_CONTENT).await;
    call(&app, "POST", &check, DEVICE,
        json!({"kind":"provider_check","outcome":"passed"}), StatusCode::NO_CONTENT).await;
    assert_eq!(read("busy-review").await, "awaiting_claim");
    let ready = call(&app, "GET", coverage, ADMIN, Value::Null, StatusCode::OK).await;
    assert!(ready["missing"].as_array().unwrap().iter().all(|stage| stage["stage"] != "plan"));
    let active = call(&app, "POST", &claim, DEVICE, larger_capacity, StatusCode::OK).await;
    let states = [read("busy-review").await, read("second-review").await];
    assert!(states.contains(&Value::Null) && states.contains(&json!("matching_workers_busy")));
    call(&app, "POST", &check, DEVICE,
        json!({"kind":"provider_check","outcome":"failed","reason":"access_denied"}), StatusCode::NO_CONTENT).await;
    call(&app, "POST", &format!("{device}/renew"), DEVICE,
        active["key"].clone(), StatusCode::NO_CONTENT).await;
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn named_review_slots_survive_catalog_changes_and_share_an_agent_profile() {
    use base64::{Engine, engine::general_purpose::STANDARD};

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let config = r#"
[workflows.release-check]
coordinator = "orchestrator"
workers = [
  { slot = "api", agent = "correctness" },
  { slot = "retry", agent = "correctness", sandbox = { resources = { cpuPercent = 75, memoryBytes = 268435456, maxProcesses = 32 } } },
  { slot = "coverage", agent = "tests" }
]
concurrency = 1
aggregation = "review-findings"
projects = ["release-project"]
"#;
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_review_swarm(config)
        .unwrap();
    let app = service.router();
    let revision = "c".repeat(40);
    let request = json!({"id":"release-check-run","project":"release-project","revision":revision,
        "patch":"diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+example\n",
        "prompt":"Review the release.","workflow":"release-check"});
    let enrollment = "c3".repeat(32);
    let credential = "c4".repeat(32);
    let claim = "/v1/devices/release-check-device/claim";
    let complete = "/v1/devices/release-check-device/complete";
    let detail_path = "/v1/reviews/release-check-run";
    let worker = |profile| json!({"worker":profile,"profiles":[profile],"capacity":3});
    let old_correctness = json!({"worker":"correctness-old","profiles":["correctness"],"capacity":3,
        "profile_capabilities":{"correctness":["limit.cpu","limit.memory","limit.processes"]}});
    let upgraded_correctness = json!({"worker":"correctness-upgraded","profiles":["correctness"],"capacity":3,
        "profile_capabilities":{"correctness":["limit.cpu","limit.memory","limit.processes","sandbox.attempt-resources"]}});
    let artifact = |assignment: &Value| -> Value {
        let content = assignment["job"]["input"]["artifact"]["content_base64"]
            .as_str()
            .unwrap();
        serde_json::from_slice(&STANDARD.decode(content).unwrap()).unwrap()
    };
    let output = |assignment: &Value, mut outcome: Value| {
        outcome["revision"] = json!(revision);
        outcome["artifactSha256"] = assignment["job"]["input"]["artifact"]["sha256"].clone();
        outcome["sessionId"] = json!("release-check-session");
        outcome["span"] =
            json!({"spanId":"5555555555555555","traceId":artifact(assignment)["traceId"]});
        json!({"key":assignment["key"],"result":{"state":"succeeded","output":outcome}})
    };
    for project in ["release-project", "unrelated-project"] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}"),
            ADMIN,
            json!({"name":project}),
            StatusCode::CREATED,
        )
        .await;
    }
    let catalog = |project: &str| format!("/v1/projects/{project}/review-workflows");
    let coverage = "/v1/projects/release-project/review-workflows/release-check/coverage";
    call(
        &app,
        "GET",
        coverage,
        "invalid-token",
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "GET",
        "/v1/projects/unrelated-project/review-workflows/release-check/coverage",
        ADMIN,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;
    let disconnected = call(&app, "GET", coverage, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(disconnected["onlineWorkers"], 0);
    assert_eq!(disconnected["missing"].as_array().unwrap().len(), 5);
    assert_eq!(
        call(
            &app,
            "GET",
            &catalog("release-project"),
            ADMIN,
            Value::Null,
            StatusCode::OK
        )
        .await,
        json!({"workflows":["release-check"]}),
    );
    assert_eq!(
        call(
            &app,
            "GET",
            &catalog("unrelated-project"),
            ADMIN,
            Value::Null,
            StatusCode::OK
        )
        .await,
        json!({"workflows":[]}),
    );
    let mut forbidden = request.clone();
    forbidden["project"] = json!("unrelated-project");
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        forbidden,
        StatusCode::FORBIDDEN,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/admin/devices/release-check-device",
        ADMIN,
        json!({"enrollment_token":enrollment,"projects":["release-project"],
            "profiles":["orchestrator","correctness","tests"],"capacity":3}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/devices/release-check-device/enroll",
        &enrollment,
        json!({"credential":credential}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        request.clone(),
        StatusCode::CREATED,
    )
    .await;
    service.advance_reviews().await.unwrap();

    let queued = call(&app, "GET", detail_path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(
        queued["stages"]["plan"]["workerWait"],
        json!({"state":"no_online_workers","profile":"orchestrator","requiredCapabilities":[]})
    );
    call(
        &app,
        "POST",
        claim,
        &credential,
        old_correctness.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let plan = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    let input = artifact(&plan);
    assert_eq!(input["workflow"], "release-check");
    assert_eq!(
        input["workers"],
        json!([
            {"slot":"api","agent":"correctness"},{"slot":"retry","agent":"correctness"},{"slot":"coverage","agent":"tests"}
        ])
    );
    let plan_actions = json!({"actions":[{
        "type":"swarm","workflow":"release-check","workers":[
            review_brief("coverage", "Check coverage."), review_brief("retry", "Check retry behavior."),
            review_brief("api", "Check API compatibility.")
        ]
    }]});
    call(
        &app,
        "POST",
        complete,
        &credential,
        output(&plan, plan_actions.clone()),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let queued = call(&app, "GET", detail_path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(
        queued["stages"]["api"]["workerWait"]["state"],
        "awaiting_claim"
    );
    assert!(queued["stages"].get("retry").is_none());
    assert!(queued["stages"]["plan"].get("workerWait").is_none());
    let first = call(
        &app,
        "POST",
        claim,
        &credential,
        old_correctness.clone(),
        StatusCode::OK,
    )
    .await;
    assert!(first["job"]["input"].get("sandboxResources").is_none());
    assert_eq!(
        artifact(&first)["prompt"],
        "Review the release.\n\nCheck API compatibility.\n\nEvidence to return: Return the api evidence.\nVerification procedure: Check the api evidence against the patch."
    );
    let partial = call(&app, "GET", coverage, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(
        partial,
        json!({
            "onlineWorkers": 2,
            "supportedMode": true,
            "missing": [
                {"stage":"retry","profile":"correctness","capabilities":["sandbox.attempt-resources","limit.cpu","limit.memory","limit.processes"]},
                {"stage":"coverage","profile":"tests","capabilities":[]}
            ]
        })
    );
    let source_only = call(
        &app,
        "GET",
        &format!("{coverage}?sourceOnly=true"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(source_only["missing"].as_array().unwrap().len(), 5);
    assert_eq!(
        source_only["missing"][0]["capabilities"],
        json!(["review.snapshot-only"])
    );
    call(
        &app,
        "POST",
        claim,
        &credential,
        worker("correctness"),
        StatusCode::NO_CONTENT,
    )
    .await;

    drop(app);
    drop(service);
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    assert_eq!(
        call(
            &app,
            "GET",
            &catalog("release-project"),
            ADMIN,
            Value::Null,
            StatusCode::OK
        )
        .await,
        json!({"workflows":["review"]}),
    );
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        request.clone(),
        StatusCode::OK,
    )
    .await;
    let finding = json!({"file":"a","line":1,"evidence":"example","message":"Check the API.","severity":"warning"});
    call(
        &app,
        "POST",
        complete,
        &credential,
        output(
            &first,
            json!({"report":{"profile":"correctness","evidence":[],"findings":[finding.clone()]}}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    call(
        &app,
        "POST",
        claim,
        &credential,
        old_correctness,
        StatusCode::NO_CONTENT,
    )
    .await;
    let queued = call(&app, "GET", detail_path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(
        queued["stages"]["retry"]["workerWait"]["state"],
        "no_matching_worker"
    );
    assert_eq!(
        queued["stages"]["retry"]["workerWait"]["requiredCapabilities"],
        json!([
            "limit.cpu",
            "limit.memory",
            "limit.processes",
            "sandbox.attempt-resources"
        ])
    );
    let second = call(
        &app,
        "POST",
        claim,
        &credential,
        upgraded_correctness,
        StatusCode::OK,
    )
    .await;
    assert_ne!(first["job"]["id"], second["job"]["id"]);
    assert_eq!(
        second["job"]["input"]["sandboxResources"],
        json!({"cpuPercent":75,"memoryBytes":268435456,"maxProcesses":32}),
    );
    assert_eq!(
        second["job"]["required_capabilities"],
        json!(["limit.cpu", "limit.memory", "limit.processes", "sandbox.attempt-resources"]),
    );
    assert_eq!(
        artifact(&second)["prompt"],
        "Review the release.\n\nCheck retry behavior.\n\nEvidence to return: Return the retry evidence.\nVerification procedure: Check the retry evidence against the patch."
    );
    call(
        &app,
        "POST",
        claim,
        &credential,
        worker("tests"),
        StatusCode::NO_CONTENT,
    )
    .await;
    let mut unsupported_finding = finding.clone();
    unsupported_finding["evidence"] = json!("not in the patch");
    call(
        &app,
        "POST",
        complete,
        &credential,
        output(
            &second,
            json!({"report":{"profile":"correctness","evidence":[],"findings":[unsupported_finding]}}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let third = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("tests"),
        StatusCode::OK,
    )
    .await;
    assert!(third["job"]["input"].get("sandboxResources").is_none());
    call(
        &app,
        "POST",
        complete,
        &credential,
        output(
            &third,
            json!({"report":{"profile":"tests","evidence":null,"findings":[]}}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let synthesis = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    let input = artifact(&synthesis);
    assert_eq!(input["workflow"], "release-check");
    assert_eq!(input["failedSlots"], json!(["retry", "coverage"]));
    assert_eq!(input["reports"][0]["slot"], "api");
    assert_eq!(input["reports"].as_array().unwrap().len(), 1);
    call(
        &app,
        "POST",
        complete,
        &credential,
        output(
            &synthesis,
            json!({"actions":[{"type":"finalize","findings":[finding]}]}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let result = call(
        &app,
        "GET",
        "/v1/reviews/release-check-run",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(result["phase"], "partial");
    assert_eq!(result["workflow"], "release-check");
    assert_eq!(
        result["stageOrder"],
        json!(["plan", "api", "retry", "coverage", "synthesis"])
    );
    assert_eq!(result["stages"]["retry"]["profile"], "correctness");
    assert_eq!(result["stages"]["retry"]["state"], "succeeded");
    assert_eq!(
        result["stages"]["retry"]["reportVerdict"],
        "unsupported_citation"
    );
    assert_eq!(result["stages"]["api"]["reportVerdict"], "accepted");
    assert_eq!(
        result["stages"]["coverage"]["reportVerdict"],
        "invalid_report"
    );
    assert!(result["stages"]["plan"].get("reportVerdict").is_none());
    assert_eq!(result["findings"].as_array().unwrap().len(), 1);

    drop(app);
    drop(service);
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_review_swarm(config)
        .unwrap();
    let app = service.router();
    let restored = call(
        &app,
        "GET",
        "/v1/reviews/release-check-run",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        restored["stages"]["retry"]["reportVerdict"],
        "unsupported_citation"
    );
    let mut request = request;
    request["id"] = json!("cancel-release-check");
    let path = "/v1/reviews/cancel-release-check";
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        request,
        StatusCode::CREATED,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let plan = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    call(
        &app,
        "POST",
        complete,
        &credential,
        output(&plan, plan_actions),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let started = call(
        &app,
        "POST",
        claim,
        &credential,
        worker("correctness"),
        StatusCode::OK,
    )
    .await;
    assert!(started["job"]["id"].as_str().unwrap().ends_with("api"));
    drop(app);
    drop(service);
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    call(
        &app,
        "POST",
        &format!("{path}/cancel"),
        ADMIN,
        Value::Null,
        StatusCode::ACCEPTED,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let result = call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(result["phase"], "cancelling");
    assert_eq!(result["stages"]["api"]["attempts"][0]["state"], "cancelled");
    call(
        &app,
        "POST",
        "/v1/devices/release-check-device/cleanup",
        &credential,
        started["key"].clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let result = call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(result["phase"], "cancelled");
    assert_eq!(result["cancellationCleanup"], "confirmed");
    assert!(result["stages"].get("retry").is_none());
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn implementation_input_artifacts_are_immutable_and_executor_scoped() {
    use sha2::{Digest, Sha256};

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let config = json!({"input-project":{"executorId":"inputs","token":GRANT}});
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_implementation_executors(&config.to_string())
        .unwrap()
        .router();
    call(
        &app,
        "PUT",
        "/v1/projects/input-project",
        ADMIN,
        json!({"name":"Inputs"}),
        StatusCode::CREATED,
    )
    .await;
    let content = "verification data α\r\n\"literal quotes\"\n";
    let artifact = |content: &str| {
        json!({"kind":"text","name":"input.txt",
               "sha256":format!("{:x}",Sha256::digest(content.as_bytes())),"content":content})
    };
    let input = artifact(content);
    let request = json!({"project":"input-project","requestId":"user-input-1","outcome":"Use the declared input",
                        "inputArtifacts":[input.clone()]});
    let manifest =
        json!([{"kind":"text","name":"input.txt","sha256":input["sha256"],"bytes":content.len()}]);
    let submitted = call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        request.clone(),
        StatusCode::ACCEPTED,
    )
    .await;
    let id = submitted["id"].as_str().unwrap();
    assert_eq!(submitted["inputArtifacts"], manifest);
    assert_eq!(submitted["taskRequest"]["inputArtifacts"], manifest);
    assert!(!submitted.to_string().contains("verification data"));

    let mut tampered = request.clone();
    tampered["inputArtifacts"][0]["content"] = json!("changed bytes");
    call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        tampered,
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    let mut conflicting = request.clone();
    conflicting["inputArtifacts"] = json!([artifact("another valid artifact")]);
    call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        conflicting,
        StatusCode::CONFLICT,
    )
    .await;
    for bad_artifacts in [
        json!([input.clone(), input.clone()]),
        json!([artifact("contains\0NUL")]),
        json!([artifact(&"α".repeat(32_769))]),
    ] {
        let mut invalid = request.clone();
        invalid["inputArtifacts"] = bad_artifacts;
        call(
            &app,
            "POST",
            "/v1/tasks",
            ADMIN,
            invalid,
            StatusCode::UNPROCESSABLE_ENTITY,
        )
        .await;
    }
    let mut review = request.clone();
    review["review"] = json!({"revision":"a".repeat(40),"patch":"diff --git a/r b/r\nnew file mode 100644\nindex 0000000..e69de29\n"});
    call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        review,
        StatusCode::BAD_REQUEST,
    )
    .await;

    drop(app);
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_implementation_executors(&config.to_string())
        .unwrap()
        .router();
    let replayed = call(&app, "POST", "/v1/tasks", ADMIN, request, StatusCode::OK).await;
    assert_eq!(replayed["id"], id);
    assert_eq!(replayed["inputArtifacts"], manifest);

    let poll_body = json!({"executorId":"inputs","localInstance":"a".repeat(32)});
    let poll = "/v1/project-executor/input-project/poll";
    call(
        &app,
        "POST",
        poll,
        OTHER,
        poll_body.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let assigned = call(&app, "POST", poll, GRANT, poll_body, StatusCode::OK).await;
    assert_eq!(assigned["tasks"][0]["id"], id);
    assert_eq!(
        assigned["tasks"][0]["localRequest"]["inputArtifacts"],
        json!([input])
    );
    let session = format!("operator-{}", "d".repeat(64));
    let sync = format!("/v1/project-executor/input-project/{id}/sync");
    for (after, observed) in [
        (0, session.clone()),
        (1, format!("operator-{}", "e".repeat(64))),
    ] {
        let events = if after == 0 {
            json!([{"cursor":1,"phase":"delegated","state":"running"}])
        } else {
            json!([])
        };
        call(
            &app,
            "POST",
            &sync,
            GRANT,
            json!({
                "executorId":"inputs","localInstance":"a".repeat(32),"after":after,"events":events,
                "observation":{"phase":"delegated","state":"running","operatorSessionId":observed,
                "operatorTurns":[{"answer":"private project context"}]},
            }),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    let detail = call(
        &app,
        "GET",
        &format!("/v1/tasks/{id}"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(detail["operatorSessionId"], session);
    assert!(detail.get("operatorTurns").is_none());
    assert_eq!(
        sqlx::query_scalar::<_, bool>("SELECT NOT (request::text LIKE '%verification data%') FROM pika_implementation_tasks WHERE id=$1")
            .bind(id).fetch_one(&sqlx::PgPool::connect(&url).await.unwrap()).await.unwrap(),
        true,
    );
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn implementation_retry_replays_frozen_inputs_and_preserves_the_original() {
    use sha2::{Digest, Sha256};

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let assets = env::temp_dir().join(format!("pika-retry-web-{}", std::process::id()));
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(
        assets.join("central.html"),
        "<title>Implementation retry</title>",
    )
    .unwrap();
    let open = async |executor: &str| {
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .with_workspace_ui(&assets, OTHER)
            .unwrap()
            .with_implementation_executors(
                &json!({"retry-project":{"executorId":executor,"token":GRANT}}).to_string(),
            )
            .unwrap()
            .router()
    };
    let app = open("original").await;
    let project = "/v1/projects/retry-project";
    let issue = "/v1/projects/retry-project/issues/spec";
    call(
        &app,
        "PUT",
        project,
        ADMIN,
        json!({"name":"Retry"}),
        StatusCode::CREATED,
    )
    .await;
    let issue_body = json!({"title":"Original title","description":"Original description","criteria":"Original criteria"});
    let issue_at_submission =
        call(&app, "PUT", issue, ADMIN, issue_body, StatusCode::CREATED).await;

    let content = "\u{feff}original α\r\n";
    let artifact = json!({"kind":"text","name":"fixture.txt","content":content,
        "sha256":format!("{:x}",Sha256::digest(content.as_bytes()))});
    let task = json!({"requestId":"initial","project":"retry-project","issueId":"spec","outcome":"Implement spec",
        "constraints":["User constraint"],"criteria":["User criteria"],"inputArtifacts":[artifact],
        "skills":{"operator":[]},"sandbox":{"implementation":{"tools":["read","edit"],"timeoutMs":10000}}});
    let original = call(
        &app,
        "POST",
        "/v1/tasks",
        OTHER,
        task.clone(),
        StatusCode::ACCEPTED,
    )
    .await;
    let source = original["id"].as_str().unwrap();
    let source_detail = format!("/v1/tasks/{source}");
    let path = format!("{issue}/implementations/{source}/retry");
    let claim = json!({"requestId":"rerun-a"});
    call(
        &app,
        "POST",
        &path,
        OTHER,
        claim.clone(),
        StatusCode::CONFLICT,
    )
    .await;

    let poll = async |app: &Router, executor: &str| {
        call(app, "POST",
            "/v1/project-executor/retry-project/poll?projectTaskSkills=true&projectTaskSandbox=true",
            GRANT,json!({"executorId":executor,"localInstance":"a".repeat(32)}),StatusCode::OK).await
    };
    let finish = async |app: &Router, executor: &str, id: &str, state: &str| {
        let mut observation = json!({"phase":state,"state":state,"error":"Fixture failure"});
        if state == "cancelled" {
            observation["startedAtMs"] = json!(100);
            observation["applicationStartedAtMs"] = json!(200);
            observation["finishedAtMs"] = json!(300);
        }
        call(
            app,
            "POST",
            &format!("/v1/project-executor/retry-project/{id}/sync"),
            GRANT,
            json!({"executorId":executor,"localInstance":"a".repeat(32),"after":0,
                "events":[{"cursor":1,"phase":state,"state":state}],"observation":observation}),
            StatusCode::NO_CONTENT,
        )
        .await;
    };
    let original_assignment = poll(&app, "original").await["tasks"][0].clone();
    assert_eq!(original_assignment["id"], source);
    finish(&app, "original", source, "failed").await;
    let failed = call(
        &app,
        "GET",
        &source_detail,
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(failed["canRetry"], true);
    call(&app, "PATCH", issue, ADMIN,
        json!({"title":"New title","description":"New description","criteria":"New criteria","version":issue_at_submission["version"]}),
        StatusCode::OK).await;
    drop(app);
    let app = open("replacement").await;

    call(
        &app,
        "POST",
        &path,
        GRANT,
        claim.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let wrong_scope = path.replace("/issues/spec/", "/issues/another/");
    call(
        &app,
        "POST",
        &wrong_scope,
        OTHER,
        claim.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    call(
        &app,
        "POST",
        &path,
        OTHER,
        json!({"requestId":"initial"}),
        StatusCode::CONFLICT,
    )
    .await;
    let rerun = call(
        &app,
        "POST",
        &path,
        OTHER,
        claim.clone(),
        StatusCode::ACCEPTED,
    )
    .await;
    let id = "implementation-rerun-a";
    assert_eq!(rerun, json!({"id":id}));
    let alias = json!({"requestId":"rerun-b"});
    for replay in [claim.clone(), alias.clone()] {
        assert_eq!(
            call(&app, "POST", &path, OTHER, replay, StatusCode::OK).await,
            rerun
        );
    }
    for reserved in ["rerun-a", "rerun-b"] {
        let mut ordinary = task.clone();
        ordinary["requestId"] = json!(reserved);
        call(
            &app,
            "POST",
            "/v1/tasks",
            OTHER,
            ordinary,
            StatusCode::CONFLICT,
        )
        .await;
    }

    let rerun_detail = format!("/v1/tasks/{id}");
    let detail = call(
        &app,
        "GET",
        &rerun_detail,
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(detail["retryOfTaskId"], source);
    assert_eq!(detail["canRetry"], false);
    assert_eq!(detail["issueRequirements"], original["issueRequirements"]);
    assert_eq!(
        detail["executionInstructions"],
        original["executionInstructions"]
    );
    assert_eq!(detail["inputArtifacts"], original["inputArtifacts"]);
    assert_ne!(detail["traceId"], original["traceId"]);
    assert!(!detail.to_string().contains("original α"));
    let source_with_history = call(
        &app,
        "GET",
        &source_detail,
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(source_with_history["state"], "failed");
    assert_eq!(
        source_with_history["retries"],
        json!([{"id":id,"outcome":"Implement spec","state":"queued"}])
    );
    let rerun_assignment = poll(&app, "replacement").await["tasks"][0].clone();
    assert_eq!(rerun_assignment["id"], id);
    let mut rerun_request = rerun_assignment["localRequest"].clone();
    let original_request = &original_assignment["localRequest"];
    assert_ne!(rerun_request["requestId"], original_request["requestId"]);
    rerun_request["requestId"] = original_request["requestId"].clone();
    assert_eq!(rerun_request, *original_request);
    finish(&app, "replacement", id, "failed").await;
    assert_eq!(
        call(&app, "POST", &path, OTHER, alias, StatusCode::OK).await,
        rerun
    );
    let retry_of_retry = format!("{issue}/implementations/{id}/retry");
    let ancestor_alias = json!({"requestId":"rerun-from-child"});
    let parallel_retry = async |path: &str, payload: Value| {
        let request = Request::builder()
            .method("POST")
            .uri(path)
            .header("authorization", format!("Bearer {OTHER}"))
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let body = response.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice::<Value>(&body).unwrap())
    };
    let ((root_status, later), (child_status, child)) =
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(
                parallel_retry(&path, json!({"requestId":"rerun-c"})),
                parallel_retry(&retry_of_retry, ancestor_alias.clone())
            )
        })
        .await
        .unwrap();
    let mut statuses = [root_status, child_status];
    statuses.sort_unstable();
    assert_eq!(statuses, [StatusCode::OK, StatusCode::ACCEPTED]);
    assert_eq!(later, child);
    let later_id = later["id"].as_str().unwrap();
    let intermediate = call(
        &app,
        "GET",
        &rerun_detail,
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        intermediate["retries"],
        json!([{"id":later_id,"outcome":"Implement spec","state":"queued"}])
    );
    let history = call(
        &app,
        "GET",
        &source_detail,
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(history["retries"].as_array().unwrap().len(), 2);
    assert_eq!(poll(&app, "replacement").await["tasks"][0]["id"], later_id);
    finish(&app, "replacement", later_id, "cancelled").await;
    let done = call(
        &app,
        "GET",
        &format!("/v1/tasks/{later_id}"),
        OTHER,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(done["applicationStartedAtMs"], 200);
    for (retry_path, task_detail) in [(&path, &source_detail), (&retry_of_retry, &rerun_detail)] {
        assert_eq!(
            call(&app, "GET", task_detail, OTHER, Value::Null, StatusCode::OK).await["canRetry"],
            false
        );
        call(
            &app,
            "POST",
            retry_path,
            OTHER,
            json!({"requestId":"cannot-retry-application"}),
            StatusCode::CONFLICT,
        )
        .await;
    }
    assert_eq!(
        call(
            &app,
            "POST",
            &retry_of_retry,
            OTHER,
            ancestor_alias.clone(),
            StatusCode::OK
        )
        .await,
        later
    );
    call(
        &app,
        "POST",
        &path,
        OTHER,
        ancestor_alias,
        StatusCode::CONFLICT,
    )
    .await;
    std::fs::remove_dir_all(assets).unwrap();
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn task_group_submits_atomically_and_replays_scoped_child_events() {
    const COLLECTION: &str = "/v1/task-groups";

    async fn submit(app: &Router, token: &str, request: Value, status: StatusCode) -> Value {
        call(app, "POST", COLLECTION, token, request, status).await
    }

    async fn get(app: &Router, path: &str, token: &str, status: StatusCode) -> Value {
        call(app, "GET", path, token, Value::Null, status).await
    }

    async fn cancel(app: &Router, path: &str, token: &str) -> Value {
        call(app, "POST", path, token, json!({}), StatusCode::ACCEPTED).await
    }

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let assets = env::temp_dir().join(format!("pika-group-web-{}", std::process::id()));
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("central.html"), "<title>Task groups</title>").unwrap();
    let executors = json!({
        "group-api":{"executorId":"solver","token":GRANT},
        "group-web":{"executorId":"solver","token":DEVICE}
    })
    .to_string();
    let open = || async {
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .with_workspace_ui(&assets, OTHER)
            .unwrap()
            .with_implementation_executors(&executors)
            .unwrap()
            .router()
    };
    let app = open().await;
    for (project, issue) in [("group-api", "contract"), ("group-web", "consumer")] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}"),
            ADMIN,
            json!({"name":project}),
            StatusCode::CREATED,
        )
        .await;
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}/issues/{issue}"),
            ADMIN,
            json!({"title":issue,"description":"Synchronize the contract","criteria":"Keep existing callers working"}),
            StatusCode::CREATED,
        )
        .await;
    }

    let group = "/v1/task-groups/group-contract-rollout";
    let request = json!({
        "requestId":"contract-rollout",
        "outcome":"Roll out the new API contract.",
        "targets":[
            {"project":"group-api","issueId":"contract"},
            {"project":"group-web","issueId":"consumer"}
        ]
    });
    let mut missing_issue = request.clone();
    missing_issue["targets"][1]["issueId"] = json!("contract");
    submit(&app, OTHER, missing_issue, StatusCode::NOT_FOUND).await;
    get(&app, group, ADMIN, StatusCode::NOT_FOUND).await;
    let db = sqlx::PgPool::connect(&url).await.unwrap();
    let queued_tasks =
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM pika_implementation_tasks")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(queued_tasks, 0);

    let mut duplicate = request.clone();
    duplicate["targets"][1] = duplicate["targets"][0].clone();
    submit(&app, ADMIN, duplicate, StatusCode::BAD_REQUEST).await;

    let (created, retried) = tokio::join!(
        submit(&app, OTHER, request.clone(), StatusCode::ACCEPTED),
        submit(&app, OTHER, request.clone(), StatusCode::ACCEPTED)
    );
    assert_eq!(created, retried);
    assert_eq!(created["id"], "group-contract-rollout");
    assert_eq!(created["kind"], "implementation-group");
    assert_eq!(created["outcome"], request["outcome"]);
    assert_eq!(created["state"], "queued");
    let targets = created["targets"].as_array().unwrap();
    assert_eq!(targets.len(), 2);
    for (index, task) in targets.iter().enumerate() {
        assert_eq!(task["project"], request["targets"][index]["project"]);
        assert_eq!(task["issueId"], request["targets"][index]["issueId"]);
        assert_eq!(task["state"], "queued");
        let id = task["id"].as_str().unwrap();
        let detail = get(&app, &format!("/v1/tasks/{id}"), OTHER, StatusCode::OK).await;
        assert_eq!(detail["outcome"], request["outcome"]);
        assert_eq!(detail["project"], task["project"]);
        assert_eq!(detail["issueId"], task["issueId"]);
        assert_eq!(detail["groupId"], created["id"]);
        assert_eq!(detail["traceId"], created["traceId"]);
    }
    let headers = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT upstream_traceparent FROM pika_implementation_tasks WHERE group_id=$1",
    )
    .bind(created["id"].as_str().unwrap())
    .fetch_all(&db)
    .await
    .unwrap();
    let [child_header] = headers.as_slice() else {
        panic!("expected one shared parent for browser-submitted children: {headers:?}");
    };
    let trace = created["traceId"].as_str().unwrap();
    assert!(child_header.starts_with(&format!("00-{trace}-")));
    assert!(child_header.ends_with("-01"));
    let upstream = sqlx::query_scalar::<_, Option<String>>(
        "SELECT upstream_traceparent FROM pika_implementation_task_groups WHERE id=$1",
    )
    .bind(created["id"].as_str().unwrap())
    .fetch_one(&db)
    .await
    .unwrap();
    assert!(upstream.is_none());
    assert_ne!(targets[0]["id"], targets[1]["id"]);
    let mut different = request.clone();
    different["outcome"] = json!("Roll out different changes.");
    submit(&app, OTHER, different, StatusCode::CONFLICT).await;

    let events_path = format!("{group}/events");
    let queued = get(&app, &events_path, OTHER, StatusCode::OK).await;
    assert_eq!(queued["state"], "queued");
    let queued_events = queued["events"].as_array().unwrap();
    assert_eq!(queued_events.len(), 2);
    for target in targets {
        assert!(
            queued_events
                .iter()
                .any(|event| event["taskId"] == target["id"]
                    && event["project"] == target["project"]
                    && event["state"] == "queued")
        );
    }
    let first_cursor = queued_events[0]["cursor"].as_i64().unwrap();
    let cursor = queued_events[1]["cursor"].as_i64().unwrap();
    assert!(first_cursor < cursor);
    let suffix = get(
        &app,
        &format!("{events_path}?after={first_cursor}"),
        OTHER,
        StatusCode::OK,
    )
    .await;
    assert_eq!(suffix["events"], json!([queued_events[1]]));

    let cancel_path = format!("{group}/cancel");
    let cancelled = cancel(&app, &cancel_path, OTHER).await;
    assert_eq!(cancelled["state"], "cancelled");
    assert!(
        cancelled["targets"]
            .as_array()
            .unwrap()
            .iter()
            .all(|target| target["state"] == "cancelled")
    );
    assert_eq!(cancel(&app, &cancel_path, OTHER).await, cancelled);
    drop(app);
    let app = open().await;
    assert_eq!(get(&app, group, OTHER, StatusCode::OK).await, cancelled);
    let replay = get(
        &app,
        &format!("{events_path}?after={cursor}"),
        OTHER,
        StatusCode::OK,
    )
    .await;
    assert_eq!(replay["state"], "cancelled");
    let cancelled_events = replay["events"].as_array().unwrap();
    assert_eq!(cancelled_events.len(), 2);
    for target in targets {
        assert!(
            cancelled_events
                .iter()
                .any(|event| event["taskId"] == target["id"]
                    && event["project"] == target["project"]
                    && event["state"] == "cancelled")
        );
    }

    let mut colliding_request = request;
    colliding_request["requestId"] = json!("admin-rollout");
    let mut private = colliding_request.clone();
    private["targets"][1]
        .as_object_mut()
        .unwrap()
        .remove("issueId");
    submit(&app, OTHER, private.clone(), StatusCode::BAD_REQUEST).await;
    let private_group = submit(&app, ADMIN, private, StatusCode::ACCEPTED).await;
    submit(&app, OTHER, colliding_request, StatusCode::NOT_FOUND).await;
    let private_path = format!("{COLLECTION}/{}", private_group["id"].as_str().unwrap());
    for (method, path) in [
        ("GET", private_path.clone()),
        ("GET", format!("{private_path}/events")),
        ("POST", format!("{private_path}/cancel")),
    ] {
        call(
            &app,
            method,
            &path,
            OTHER,
            Value::Null,
            StatusCode::NOT_FOUND,
        )
        .await;
    }
    let visible = get(&app, &private_path, ADMIN, StatusCode::OK).await;
    assert_eq!(visible["state"], "queued");
    let child_id = private_group["targets"][0]["id"].as_str().unwrap();
    let visible_child = get(
        &app,
        &format!("/v1/tasks/{child_id}"),
        OTHER,
        StatusCode::OK,
    )
    .await;
    assert!(visible_child.get("groupId").is_none());
    let operator_list = get(&app, COLLECTION, OTHER, StatusCode::OK).await;
    let administrator_list = get(&app, COLLECTION, ADMIN, StatusCode::OK).await;
    assert_eq!(operator_list["items"], json!([cancelled]));
    assert_eq!(
        administrator_list["items"],
        json!([private_group, cancelled])
    );

    let instance = "a".repeat(32);
    let assignments = call(
        &app,
        "POST",
        "/v1/project-executor/group-api/poll",
        GRANT,
        json!({"executorId":"solver","localInstance":instance}),
        StatusCode::OK,
    )
    .await;
    assert_eq!(assignments["tasks"][0]["id"], child_id);
    call(
        &app,
        "POST",
        &format!("/v1/project-executor/group-api/{child_id}/sync"),
        GRANT,
        json!({
            "executorId":"solver","localInstance":instance,
            "after":0,
            "events":[{"cursor":1,"phase":"failed","state":"failed"}],
            "observation":{"phase":"failed","state":"failed"}
        }),
        StatusCode::NO_CONTENT,
    )
    .await;
    let partial = get(&app, &private_path, ADMIN, StatusCode::OK).await;
    assert_eq!(partial["targets"][0]["state"], "failed");
    assert_eq!(partial["targets"][1]["state"], "queued");
    assert!(!matches!(
        partial["state"].as_str().unwrap(),
        "failed" | "succeeded" | "cancelled"
    ));
    let mixed = cancel(&app, &format!("{private_path}/cancel"), ADMIN).await;
    assert_eq!(mixed["state"], "failed");
    assert_eq!(mixed["targets"][0]["state"], "failed");
    assert_eq!(mixed["targets"][1]["state"], "cancelled");
    std::fs::remove_dir_all(assets).unwrap();
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn task_group_dependencies_gate_dispatch_and_propagate_failure_across_restart() {
    const GROUPS: &str = "/v1/task-groups";
    const PROJECTS: [(&str, &str); 4] = [
        ("dependency-release", GRANT),
        ("dependency-api", DEVICE),
        ("dependency-worker", OTHER),
        ("dependency-schema", REPLACEMENT),
    ];
    let executor = json!({"executorId":"solver","localInstance":"1".repeat(32)});
    let assignments = async |app: &Router, target: usize| {
        let (project, token) = PROJECTS[target];
        call(
            app,
            "POST",
            &format!("/v1/project-executor/{project}/poll"),
            token,
            executor.clone(),
            StatusCode::OK,
        )
        .await["tasks"]
            .as_array()
            .unwrap()
            .clone()
    };
    let observe = async |app: &Router,
                         group: &Value,
                         target: usize,
                         after: i64,
                         observation: Value,
                         status: StatusCode| {
        let (project, token) = PROJECTS[target];
        let id = group["targets"][target]["id"].as_str().unwrap();
        let mut body = executor.clone();
        let mut event = observation.clone();
        event["cursor"] = json!(after + 1);
        body["after"] = json!(after);
        body["events"] = json!([event]);
        body["observation"] = observation;
        call(
            app,
            "POST",
            &format!("/v1/project-executor/{project}/{id}/sync"),
            token,
            body,
            status,
        )
        .await;
    };
    let committed = || {
        json!({
            "phase":"completed","state":"succeeded","commitSha":"d".repeat(40),
        })
    };
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let config = Value::Object(
        PROJECTS
            .into_iter()
            .map(|(project, token)| {
                (
                    project.to_owned(),
                    json!({"executorId":"solver","token":token}),
                )
            })
            .collect(),
    )
    .to_string();
    let connect = || async {
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .with_implementation_executors(&config)
            .unwrap()
            .with_implementation_concurrency(2)
            .unwrap()
    };
    let service = connect().await;
    let app = service.router();
    for (project, _) in PROJECTS {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}"),
            ADMIN,
            json!({"name":project}),
            StatusCode::CREATED,
        )
        .await;
    }
    let request = json!({
        "requestId":"dependency-order",
        "outcome":"Roll out the next schema version.",
        "targets":[
            {"project":PROJECTS[0].0,"dependsOn":[PROJECTS[1].0,PROJECTS[2].0]},
            {"project":PROJECTS[1].0,"outcome":"Expose the versioned endpoint.","dependsOn":[PROJECTS[3].0]},
            {"project":PROJECTS[2].0,"outcome":"Update consumer decoding.","dependsOn":[PROJECTS[3].0]},
            {"project":PROJECTS[3].0,"outcome":"Publish the versioned schema.",
             "constraints":["Retain the previous version."],"criteria":["Both versions validate."]},
        ],
    });
    let path = format!("{GROUPS}/group-dependency-order");
    for (target, dependencies) in [
        (3, json!([PROJECTS[0].0])),
        (1, json!(["outside-group"])),
        (2, json!([PROJECTS[2].0])),
        (0, json!([PROJECTS[1].0, PROJECTS[1].0])),
    ] {
        let mut invalid = request.clone();
        invalid["targets"][target]["dependsOn"] = dependencies;
        call(
            &app,
            "POST",
            GROUPS,
            ADMIN,
            invalid,
            StatusCode::BAD_REQUEST,
        )
        .await;
        call(
            &app,
            "GET",
            &path,
            ADMIN,
            Value::Null,
            StatusCode::NOT_FOUND,
        )
        .await;
    }
    let group = call(
        &app,
        "POST",
        GROUPS,
        ADMIN,
        request.clone(),
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(group["targets"][0]["outcome"], request["outcome"]);
    for target in 0..PROJECTS.len() {
        assert_eq!(group["targets"][target]["project"], PROJECTS[target].0);
        if target > 0 {
            assert_eq!(
                group["targets"][target]["outcome"],
                request["targets"][target]["outcome"]
            );
        }
    }
    assert_eq!(
        group["targets"][0]["dependsOn"],
        request["targets"][0]["dependsOn"]
    );
    assert_eq!(group["targets"][3]["dependsOn"], json!([]));
    let read_target = async |app: &Router, target: usize| {
        let id = group["targets"][target]["id"].as_str().unwrap();
        call(app, "GET", &format!("/v1/tasks/{id}"), ADMIN, Value::Null, StatusCode::OK).await
    };
    for target in 0..3 {
        assert!(assignments(&app, target).await.is_empty());
        assert_eq!(read_target(&app, target).await["queueBlock"], json!({"reason":"prerequisites"}));
    }
    let schema = assignments(&app, 3).await;
    assert_eq!(schema.len(), 1);
    assert_eq!(schema[0]["id"], group["targets"][3]["id"]);
    for field in ["outcome", "constraints", "criteria"] {
        assert_eq!(
            schema[0]["localRequest"][field],
            request["targets"][3][field]
        );
    }
    observe(
        &app,
        &group,
        3,
        0,
        json!({"phase":"delegated","state":"running"}),
        StatusCode::NO_CONTENT,
    )
    .await;
    observe(
        &app,
        &group,
        3,
        1,
        json!({"phase":"completed","state":"succeeded"}),
        StatusCode::BAD_REQUEST,
    )
    .await;

    drop(app);
    drop(service);
    let service = connect().await;
    let app = service.router();
    assert!(assignments(&app, 1).await.is_empty());
    assert!(assignments(&app, 2).await.is_empty());
    let mut changed = request.clone();
    changed["targets"][0]["dependsOn"] = json!([PROJECTS[2].0]);
    call(&app, "POST", GROUPS, ADMIN, changed, StatusCode::CONFLICT).await;
    observe(&app, &group, 3, 1, committed(), StatusCode::NO_CONTENT).await;
    assert!(read_target(&app, 1).await.get("queueBlock").is_none());
    let (api, worker) = tokio::join!(assignments(&app, 1), assignments(&app, 2));
    for (branch, assignment) in [(1, api), (2, worker)] {
        assert_eq!(assignment.len(), 1);
        assert_eq!(assignment[0]["id"], group["targets"][branch]["id"]);
        assert_eq!(
            assignment[0]["localRequest"]["outcome"],
            request["targets"][branch]["outcome"]
        );
    }
    observe(&app, &group, 1, 0, committed(), StatusCode::NO_CONTENT).await;
    assert!(assignments(&app, 0).await.is_empty());
    assert_eq!(read_target(&app, 0).await["queueBlock"], json!({"reason":"prerequisites"}));
    observe(&app, &group, 2, 0, committed(), StatusCode::NO_CONTENT).await;
    let release = assignments(&app, 0).await;
    assert_eq!(release.len(), 1);
    assert_eq!(release[0]["id"], group["targets"][0]["id"]);
    observe(&app, &group, 0, 0, committed(), StatusCode::NO_CONTENT).await;
    assert_eq!(
        call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await["state"],
        "succeeded"
    );

    let mut failure_request = request;
    failure_request["requestId"] = json!("dependency-failure");
    let failed = call(
        &app,
        "POST",
        GROUPS,
        ADMIN,
        failure_request,
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(
        assignments(&app, 3).await[0]["id"],
        failed["targets"][3]["id"]
    );
    observe(
        &app,
        &failed,
        3,
        0,
        json!({"phase":"failed","state":"failed","error":"Schema verification failed."}),
        StatusCode::NO_CONTENT,
    )
    .await;
    drop(app);
    drop(service);
    let service = connect().await;
    let app = service.router();
    for target in 0..3 {
        assert!(assignments(&app, target).await.is_empty());
    }
    for _ in 0..PROJECTS.len() {
        service.advance_implementation_dependencies().await.unwrap();
    }
    let path = format!("{GROUPS}/group-dependency-failure");
    let group = call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(group["state"], "failed");
    let events = call(
        &app,
        "GET",
        &format!("{path}/events"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    for target in 0..3 {
        assert!(assignments(&app, target).await.is_empty());
        assert_eq!(group["targets"][target]["state"], "failed");
        let id = group["targets"][target]["id"].as_str().unwrap();
        let group_events = events["events"].as_array().unwrap();
        let terminal_events = group_events
            .iter()
            .filter(|event| event["taskId"] == id && event["state"] == "failed")
            .count();
        assert_eq!(terminal_events, 1);
        let task = call(
            &app,
            "GET",
            &format!("/v1/tasks/{id}"),
            ADMIN,
            Value::Null,
            StatusCode::OK,
        )
        .await;
        assert_eq!(task["error"], "A prerequisite task did not succeed.");
    }
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn task_group_planner_publishes_scoped_work_and_applies_only_a_valid_plan() {
    use base64::{Engine, engine::general_purpose::STANDARD};

    const GROUPS: &str = "/v1/task-groups";
    const API: &str = "planner-api";
    const WEB: &str = "planner-web";
    const DB: &str = "planner-db";
    const FOREIGN: &str = "planner-foreign";
    const PLAN_CAPABILITIES: [&str; 2] = ["implementation.group.plan", "model.broker"];
    const EXPLICIT_OUTCOME: &str = "Keep existing integrations working.";
    const RETAINED_CONSTRAINT: &str = "Retain support for the current protocol.";
    const RETAINED_CRITERION: &str = "Existing clients continue to pass.";
    const SOURCE_MARKER: &str = "unshared planning issue description";
    const DEVICE_ID: &str = "group-planner";
    const FOREIGN_DEVICE_ID: &str = "foreign-group-planner";
    const TRACE_ID: &str = "12ec9e03417caae0148309a843f4f989";
    const CALLER: &str = "24a80d321a800a2a";

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let assets = env::temp_dir().join(format!("pika-group-planner-{}", std::process::id()));
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("central.html"), "<title>Task groups</title>").unwrap();
    let config = json!({
        API:{"executorId":"solver","token":GRANT},
        WEB:{"executorId":"solver","token":REPLACEMENT},
        DB:{"executorId":"solver","token":"f".repeat(64)},
    })
    .to_string();
    let connect = || async {
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .with_workspace_ui(&assets, OTHER)
            .unwrap()
            .with_implementation_executors(&config)
            .unwrap()
    };
    let service = connect().await;
    let app = service.router();
    for (project, issue) in [
        (API, "api-issue"),
        (WEB, "web-issue"),
        (DB, "db-issue"),
        (FOREIGN, "foreign-issue"),
    ] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}"),
            ADMIN,
            json!({"name":project}),
            StatusCode::CREATED,
        )
        .await;
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}/issues/{issue}"),
            ADMIN,
            json!({"title":issue,"description":SOURCE_MARKER,"criteria":""}),
            StatusCode::CREATED,
        )
        .await;
    }
    for (device, project, token, enrollment) in [
        (DEVICE_ID, API, DEVICE, "1".repeat(64)),
        (FOREIGN_DEVICE_ID, FOREIGN, &"2".repeat(64), "3".repeat(64)),
    ] {
        call(
            &app, "PUT", &format!("/v1/admin/devices/{device}"), ADMIN,
            json!({"enrollment_token":enrollment,"projects":[project],"profiles":["orchestrator"],"capacity":1}),
            StatusCode::CREATED,
        ).await;
        call(
            &app,
            "POST",
            &format!("/v1/devices/{device}/enroll"),
            &enrollment,
            json!({"credential":token}),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    let submit = async |app: &Router, request: Value, status| {
        call(app, "POST", GROUPS, OTHER, request, status).await
    };
    let claim = async |app: &Router, device: &str, token: &str, capabilities: &[&str], status| {
        call(
            app,
            "POST",
            &format!("/v1/devices/{device}/claim"),
            token,
            json!({"worker":"planner","profiles":["orchestrator"],"capacity":1,
                "profile_capabilities":{"orchestrator":capabilities}}),
            status,
        )
        .await
    };
    let finish = async |app: &Router, lease: &Value, plan: Value, status| {
        call(
            app,
            "POST",
            &format!("/v1/devices/{DEVICE_ID}/complete"),
            DEVICE,
            json!({"key":lease["key"],"result":{"state":"succeeded","output":{
                "artifactSha256":lease["job"]["input"]["artifact"]["sha256"],"plan":plan,
            }}}),
            status,
        )
        .await;
    };
    let group_status = async |app: &Router, id: &str| {
        call(
            app,
            "GET",
            &format!("{GROUPS}/{id}"),
            OTHER,
            Value::Null,
            StatusCode::OK,
        )
        .await
    };
    let poll = async |app: &Router, project: &str, token: &str| {
        call(
            app,
            "POST",
            &format!("/v1/project-executor/{project}/poll"),
            token,
            json!({"executorId":"solver","localInstance":"5".repeat(32)}),
            StatusCode::OK,
        )
        .await["tasks"]
            .clone()
    };
    let no_children = |group: &Value| {
        assert_eq!(group["targets"].as_array().unwrap().len(), 3);
        assert!(
            group["targets"]
                .as_array()
                .unwrap()
                .iter()
                .all(|target| target["id"].is_null()),
            "{group}"
        );
    };

    let request = json!({
        "requestId":"planner-success",
        "outcome":"Change the wire contract across all three projects.",
        "planningProject":API,
        "targets":[
            {"project":API,"issueId":"api-issue","outcome":EXPLICIT_OUTCOME,
             "constraints":[RETAINED_CONSTRAINT],"criteria":[RETAINED_CRITERION]},
            {"project":WEB,"issueId":"web-issue","dependsOn":[API]},
            {"project":DB,"issueId":"db-issue"},
        ],
    });
    let mut wrong_project = request.clone();
    wrong_project["planningProject"] = json!(FOREIGN);
    submit(&app, wrong_project, StatusCode::BAD_REQUEST).await;
    let mut wrong_issue = request.clone();
    wrong_issue["targets"][1]["issueId"] = json!("foreign-issue");
    submit(&app, wrong_issue, StatusCode::NOT_FOUND).await;
    let caller_header = format!("00-{TRACE_ID}-{CALLER}-01");
    let response = app
        .clone()
        .oneshot(
            Request::post(GROUPS)
                .header("authorization", format!("Bearer {OTHER}"))
                .header("content-type", "application/json")
                .header("traceparent", &caller_header)
                .body(Body::from(request.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    let group: Value = serde_json::from_slice(
        &axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(group["traceId"], TRACE_ID);
    assert_eq!(group["phase"], "planning");
    assert_eq!(group["planning"]["project"], API);
    assert_eq!(group["planning"]["state"], "pending");
    let db = sqlx::PgPool::connect(&url).await.unwrap();
    let (persisted_caller, group_header) = sqlx::query_as::<_, (String, String)>(
        "SELECT task_group.upstream_traceparent, plan.upstream_traceparent
         FROM pika_implementation_task_groups task_group
         JOIN pika_implementation_group_plans plan ON plan.group_id=task_group.id
         WHERE task_group.id=$1",
    )
    .bind(group["id"].as_str().unwrap())
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(persisted_caller, caller_header);
    assert_ne!(group_header, caller_header);
    assert!(group_header.starts_with(&format!("00-{TRACE_ID}-")));
    assert!(group_header.ends_with("-01"));
    let job = format!(
        "implementation-group-plan-{}",
        group["id"].as_str().unwrap()
    );
    call(
        &app,
        "POST",
        "/v1/jobs",
        ADMIN,
        json!({"id":job,"project":API,"profile":"orchestrator","input":{},"max_attempts":1}),
        StatusCode::BAD_REQUEST,
    )
    .await;
    no_children(&group);
    assert_eq!(poll(&app, API, GRANT).await, json!([]));
    assert_eq!(poll(&app, DB, &"f".repeat(64)).await, json!([]));

    let replica = connect().await;
    tokio::try_join!(
        service.advance_implementation_group_plans(),
        replica.advance_implementation_group_plans()
    )
    .unwrap();
    drop(app);
    drop(service);
    drop(replica);
    let service = connect().await;
    let app = service.router();
    service.advance_implementation_group_plans().await.unwrap();
    assert_eq!(
        submit(&app, request.clone(), StatusCode::ACCEPTED).await,
        group
    );
    call(
        &app,
        "POST",
        &format!("/v1/jobs/{job}/cancel"),
        ADMIN,
        json!({}),
        StatusCode::BAD_REQUEST,
    )
    .await;
    let queued = call(
        &app,
        "GET",
        &format!("/v1/jobs/{job}/events"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    let [queued] = queued.as_array().unwrap().as_slice() else {
        panic!("expected one group planner publication: {queued}");
    };
    assert_eq!(queued["kind"], "queued");
    claim(&app, DEVICE_ID, DEVICE, &[], StatusCode::NO_CONTENT).await;
    claim(
        &app,
        DEVICE_ID,
        DEVICE,
        &["model.broker"],
        StatusCode::NO_CONTENT,
    )
    .await;
    claim(
        &app,
        FOREIGN_DEVICE_ID,
        &"2".repeat(64),
        &PLAN_CAPABILITIES,
        StatusCode::NO_CONTENT,
    )
    .await;
    let lease = claim(&app, DEVICE_ID, DEVICE, &PLAN_CAPABILITIES, StatusCode::OK).await;
    assert_eq!(lease["job"]["id"], job);
    assert_eq!(lease["job"]["project"], API);
    assert_eq!(
        lease["job"]["required_capabilities"],
        json!(PLAN_CAPABILITIES)
    );
    let body = STANDARD
        .decode(
            lease["job"]["input"]["artifact"]["content_base64"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
    let data: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(data["prompt"], request["outcome"]);
    let allowed = data["targets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|target| target["project"].as_str().unwrap())
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(allowed, std::collections::BTreeSet::from([API, WEB, DB]));
    assert!(!data.to_string().contains(SOURCE_MARKER));
    assert!(!data.to_string().contains("api-issue"));
    assert!(!data.to_string().contains(FOREIGN));
    no_children(&group_status(&app, "group-planner-success").await);

    let plan = json!({
        "targets":[
            {"project":API,"outcome":"Add the next version of the API.","dependsOn":[DB],
                "constraints":["Publish both protocol versions."],"criteria":["New clients pass."]},
            {"project":WEB,"outcome":"Switch the client to the new wire contract."},
            {"project":DB,"outcome":"Publish the compatible schema."},
        ],
    });
    finish(&app, &lease, plan.clone(), StatusCode::NO_CONTENT).await;
    no_children(&group_status(&app, "group-planner-success").await);
    drop(app);
    drop(service);
    let service = connect().await;
    let app = service.router();
    service.advance_implementation_group_plans().await.unwrap();
    let applied = group_status(&app, "group-planner-success").await;
    service.advance_implementation_group_plans().await.unwrap();
    assert_eq!(group_status(&app, "group-planner-success").await, applied);
    assert_eq!(applied["planning"]["state"], "applied");
    let parents = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT upstream_traceparent FROM pika_implementation_tasks WHERE group_id=$1",
    )
    .bind(applied["id"].as_str().unwrap())
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(parents, [group_header]);
    for index in 0..3 {
        let target = &applied["targets"][index];
        assert_eq!(target["issueId"], request["targets"][index]["issueId"]);
        assert_eq!(target["outcome"], plan["targets"][index]["outcome"]);
        assert!(target["id"].is_string(), "{target}");
    }
    let api = &applied["targets"][0];
    for required in [
        RETAINED_CONSTRAINT,
        EXPLICIT_OUTCOME,
        "Publish both protocol versions.",
    ] {
        assert!(
            api["constraints"]
                .as_array()
                .unwrap()
                .iter()
                .any(|constraint| { constraint.as_str().unwrap().contains(required) }),
            "{api}"
        );
    }
    assert!(
        api["criteria"]
            .as_array()
            .unwrap()
            .contains(&json!(RETAINED_CRITERION))
    );
    assert_eq!(api["dependsOn"], json!([DB]));
    assert_eq!(applied["targets"][1]["dependsOn"], json!([API]));
    assert_eq!(poll(&app, API, GRANT).await, json!([]));
    assert_eq!(poll(&app, WEB, REPLACEMENT).await, json!([]));
    assert_eq!(
        poll(&app, DB, &"f".repeat(64)).await[0]["id"],
        applied["targets"][2]["id"]
    );

    let mut foreign = plan.clone();
    foreign["targets"][0]["project"] = json!(FOREIGN);
    let mut cycle = plan.clone();
    cycle["targets"][0]["dependsOn"] = json!([WEB]);
    let mut forged_issue = plan.clone();
    forged_issue["targets"][0]["issueId"] = json!("foreign-issue");
    for (request_id, plan) in [
        ("planner-foreign-result", foreign),
        ("planner-cycle-result", cycle),
        ("planner-forged-issue", forged_issue),
        ("planner-malformed-result", json!({"targets":[]})),
    ] {
        let mut operation = request.clone();
        operation["requestId"] = json!(request_id);
        let added = submit(&app, operation, StatusCode::ACCEPTED).await;
        service.advance_implementation_group_plans().await.unwrap();
        let lease = claim(&app, DEVICE_ID, DEVICE, &PLAN_CAPABILITIES, StatusCode::OK).await;
        finish(&app, &lease, plan, StatusCode::NO_CONTENT).await;
        service.advance_implementation_group_plans().await.unwrap();
        let rejected = group_status(&app, added["id"].as_str().unwrap()).await;
        assert_eq!(rejected["planning"]["state"], "failed", "{rejected}");
        assert_eq!(rejected["state"], "failed");
        no_children(&rejected);
    }

    let mut operation = request;
    operation["requestId"] = json!("planner-cancel");
    let added = submit(&app, operation, StatusCode::ACCEPTED).await;
    service.advance_implementation_group_plans().await.unwrap();
    let lease = claim(&app, DEVICE_ID, DEVICE, &PLAN_CAPABILITIES, StatusCode::OK).await;
    let cancel_id = added["id"].as_str().unwrap();
    let cancelled = call(
        &app,
        "POST",
        &format!("{GROUPS}/{cancel_id}/cancel"),
        OTHER,
        json!({}),
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(cancelled["planning"]["state"], "cancelled");
    finish(&app, &lease, plan, StatusCode::CONFLICT).await;
    service.advance_implementation_group_plans().await.unwrap();
    assert_eq!(group_status(&app, cancel_id).await, cancelled);
    no_children(&cancelled);
    std::fs::remove_dir_all(assets).unwrap();
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn task_group_replay_orders_concurrent_child_event_commits() {
    async fn blocked_by(db: &sqlx::PgPool, blocker: i32) -> i32 {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(pid) = sqlx::query_scalar(
                    "SELECT pid FROM pg_stat_activity
                     WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))",
                )
                .bind(blocker)
                .fetch_optional(db)
                .await
                .unwrap()
                {
                    return pid;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("expected a blocked SQL transaction")
    }

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let db = sqlx::PgPool::connect(&url).await.unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_implementation_executors(
            &json!({
                "replay-first":{"executorId":"solver","token":GRANT},
                "replay-second":{"executorId":"solver","token":DEVICE}
            })
            .to_string(),
        )
        .unwrap()
        .router();
    for project in ["replay-first", "replay-second"] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}"),
            ADMIN,
            json!({"name":project}),
            StatusCode::CREATED,
        )
        .await;
    }
    let group = call(
        &app,
        "POST",
        "/v1/task-groups",
        ADMIN,
        json!({"requestId":"concurrent-replay","outcome":"Use the same contract.",
               "targets":[{"project":"replay-first"},{"project":"replay-second"}]}),
        StatusCode::ACCEPTED,
    )
    .await;
    let path = "/v1/task-groups/group-concurrent-replay/events";
    let before = call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await;
    let after = before["events"][1]["cursor"].as_i64().unwrap();
    let page_path = format!("{path}?after={after}");

    for (index, (project, token)) in [("replay-first", GRANT), ("replay-second", DEVICE)]
        .into_iter()
        .enumerate()
    {
        let assignment = call(
            &app,
            "POST",
            &format!("/v1/project-executor/{project}/poll"),
            token,
            json!({"executorId":"solver","localInstance":"a".repeat(32)}),
            StatusCode::OK,
        )
        .await;
        assert_eq!(assignment["tasks"][0]["id"], group["targets"][index]["id"]);
    }

    let tool_cursor: i64 = sqlx::query_scalar(
        "INSERT INTO pika_implementation_task_events(task_id,event)
         VALUES($1,'{\"phase\":\"delegated\",\"state\":\"running\",\"kind\":\"implementation_tool\"}')
         RETURNING cursor",
    )
    .bind(group["targets"][0]["id"].as_str().unwrap())
    .fetch_one(&db)
    .await
    .unwrap();
    let raw = call(&app, "GET", &page_path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(raw["events"][0]["cursor"], tool_cursor);
    assert_eq!(raw["events"][0]["kind"], "implementation_tool");
    let progress_path = format!("{page_path}&progress_only=true");

    sqlx::raw_sql(
        "CREATE FUNCTION hold_first_replay_event() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             IF NEW.event->>'state'='failed' AND EXISTS (
                SELECT 1 FROM pika_implementation_tasks WHERE id=NEW.task_id AND project='replay-first'
             ) THEN
                 PERFORM pg_advisory_xact_lock(390172);
             END IF;
             RETURN NEW;
         END;
         $$;
         CREATE TRIGGER hold_first_replay_event AFTER INSERT ON pika_implementation_task_events
         FOR EACH ROW EXECUTE FUNCTION hold_first_replay_event();",
    )
    .execute(&db)
    .await
    .unwrap();
    let mut gate = db.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(390172)")
        .execute(&mut *gate)
        .await
        .unwrap();
    let holder = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *gate)
        .await
        .unwrap();
    let fail = |index: usize, token| {
        let app = app.clone();
        let target = &group["targets"][index];
        let project = target["project"].as_str().unwrap();
        let id = target["id"].as_str().unwrap();
        let sync = format!("/v1/project-executor/{project}/{id}/sync");
        tokio::spawn(async move {
            call(
                &app,
                "POST",
                &sync,
                token,
                json!({"executorId":"solver","localInstance":"a".repeat(32),"after":0,
                    "events":[{"cursor":1,"phase":"failed","state":"failed"}],
                    "observation":{"phase":"failed","state":"failed"}}),
                StatusCode::NO_CONTENT,
            )
            .await
        })
    };
    let first = fail(0, GRANT);
    let first_pid = blocked_by(&db, holder).await;
    let mut second = fail(1, DEVICE);
    tokio::select! {
        _ = blocked_by(&db, first_pid) => {}
        result = &mut second => panic!("second event committed before the first: {result:?}"),
    }
    let partial = call(&app, "GET", &progress_path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(partial["events"], json!([]));
    gate.commit().await.unwrap();
    first.await.unwrap();
    second.await.unwrap();

    let complete = call(&app, "GET", &progress_path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(complete["state"], "failed");
    let events = complete["events"].as_array().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["taskId"], group["targets"][0]["id"]);
    assert_eq!(events[1]["taskId"], group["targets"][1]["id"]);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn workspace_executor_grant_is_durable_idempotent_and_project_scoped() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let config = json!({"grant-static":{"executorId":"fixture","token":GRANT}}).to_string();
    let open = || async {
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .with_implementation_executors(&config)
            .unwrap()
            .router()
    };
    let app = open().await;
    for project in ["grant-primary", "grant-foreign", "grant-static"] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}"),
            ADMIN,
            json!({"name":project}),
            StatusCode::CREATED,
        )
        .await;
    }
    let path = "/v1/projects/grant-primary/executor/grant";
    let token = format!("pxe_{DEVICE}");
    let grant = json!({"executorId":"fixture","token":token});
    call(
        &app,
        "PUT",
        path,
        OTHER,
        grant.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "PUT",
        path,
        ADMIN,
        json!({"executorId":"fixture","token":DEVICE}),
        StatusCode::BAD_REQUEST,
    )
    .await;
    for suffix in [ADMIN, GRANT] {
        call(
            &app,
            "PUT",
            path,
            ADMIN,
            json!({"executorId":"fixture","token":format!("pxe_{suffix}")}),
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    call(&app, "PUT", path, ADMIN, grant.clone(), StatusCode::CREATED).await;
    call(
        &app,
        "PUT",
        path,
        ADMIN,
        grant.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    for project in ["grant-foreign", "grant-static"] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}/executor/grant"),
            ADMIN,
            grant.clone(),
            StatusCode::CONFLICT,
        )
        .await;
    }
    call(
        &app,
        "PUT",
        path,
        ADMIN,
        json!({"executorId":"fixture","token":format!("pxe_{OTHER}")}),
        StatusCode::CONFLICT,
    )
    .await;
    let replacement = format!("pxe_{OTHER}");
    let replace = "/v1/projects/grant-primary/executor/grant/1/token";
    let replacement_body = json!({"token":replacement});
    for suffix in [ADMIN, GRANT] {
        call(
            &app,
            "PUT",
            replace,
            ADMIN,
            json!({"token":format!("pxe_{suffix}")}),
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    for (credential, expected) in [
        (OTHER, StatusCode::UNAUTHORIZED),
        (ADMIN, StatusCode::NO_CONTENT),
        (ADMIN, StatusCode::NO_CONTENT),
    ] {
        call(
            &app,
            "PUT",
            replace,
            credential,
            replacement_body.clone(),
            expected,
        )
        .await;
    }
    call(
        &app,
        "PUT",
        "/v1/projects/grant-foreign/executor/grant",
        ADMIN,
        grant,
        StatusCode::CONFLICT,
    )
    .await;
    drop(app);
    let app = open().await;
    let presence = "/v1/projects/grant-primary/executor";
    assert_eq!(
        call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await,
        json!({"executorId":"fixture","version":2,"canReplaceToken":true})
    );
    assert_eq!(
        call(
            &app,
            "GET",
            "/v1/projects/grant-static/executor/grant",
            ADMIN,
            Value::Null,
            StatusCode::OK
        )
        .await,
        Value::Null
    );
    assert_eq!(
        call(&app, "GET", presence, ADMIN, Value::Null, StatusCode::OK).await,
        json!({"state":"awaiting_connection","lastPollAtMs":null})
    );
    call(
        &app,
        "GET",
        presence,
        &token,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let implementation = call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        json!({"project":"grant-primary","requestId":"grant-task","outcome":"Persist the task."}),
        StatusCode::ACCEPTED,
    )
    .await;
    let poll = json!({"executorId":"fixture","localInstance":"a".repeat(32)});
    for (project, credential) in [
        ("grant-foreign", replacement.as_str()),
        ("grant-primary", DEVICE),
        ("grant-primary", token.as_str()),
        ("grant-static", replacement.as_str()),
    ] {
        call(
            &app,
            "POST",
            &format!("/v1/project-executor/{project}/poll"),
            credential,
            poll.clone(),
            StatusCode::UNAUTHORIZED,
        )
        .await;
    }
    let check_path = "/v1/projects/grant-primary/executor/model-check";
    let poll_path = "/v1/project-executor/grant-primary/poll";
    let task_path = format!("/v1/tasks/{}", implementation["id"].as_str().unwrap());
    call(&app, "POST", check_path, &replacement,
        json!({"executorId":"fixture","outcome":"failed","reason":"credentials"}), StatusCode::NO_CONTENT).await;
    assert_eq!(
        call(&app, "POST", poll_path, &replacement, poll.clone(), StatusCode::OK).await["tasks"],
        json!([])
    );
    let held = call(&app, "GET", &task_path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(held["queueBlock"], json!({"reason":"executor_model_check_failed"}));
    assert_eq!(held["state"], "queued");
    call(&app, "POST", check_path, &replacement,
        json!({"executorId":"fixture","outcome":"failed","reason":"rate_limited"}), StatusCode::NO_CONTENT).await;
    let task = call(
        &app,
        "POST",
        poll_path,
        &replacement,
        poll.clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(task["tasks"][0]["id"], implementation["id"]);
    let status = call(&app, "GET", presence, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(status["state"], "online");
    assert!(status["lastPollAtMs"].as_i64().is_some());
    let check = json!({"executorId":"fixture","outcome":"passed"});
    call(&app, "POST", check_path, ADMIN, check.clone(), StatusCode::UNAUTHORIZED).await;
    let failed = call(&app, "GET", presence, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(failed["modelCheck"]["reason"], "rate_limited");
    call(&app, "POST", check_path, &replacement,
        json!({"executorId":"fixture","outcome":"passed","reason":"rate_limited"}), StatusCode::BAD_REQUEST).await;
    call(&app, "POST", check_path, &replacement, check.clone(), StatusCode::NO_CONTENT).await;
    let checked = call(&app, "GET", presence, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(checked["state"], status["state"]);
    assert_eq!(checked["lastPollAtMs"], status["lastPollAtMs"]);
    assert_eq!(checked["modelCheck"]["outcome"], "passed");
    assert!(checked["modelCheck"].get("reason").is_none());
    assert!(checked["modelCheck"]["checkedAtMs"].as_i64().is_some());
    assert_eq!(
        call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await,
        json!({"executorId":"fixture","version":2,"canReplaceToken":true})
    );
    call(
        &app,
        "PUT",
        replace,
        ADMIN,
        replacement_body.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let database = sqlx::PgPool::connect(&url).await.unwrap();
    let mut admission = database.begin().await.unwrap();
    let holder: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *admission)
        .await
        .unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(24_780_915_617_490_373_i64)
        .execute(&mut *admission)
        .await
        .unwrap();
    let old_poll = tokio::spawn({
        let app = app.clone();
        let replacement = replacement.clone();
        let poll = poll.clone();
        async move {
            call(
                &app,
                "POST",
                poll_path,
                &replacement,
                poll,
                StatusCode::UNAUTHORIZED,
            )
            .await
        }
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let waiting: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM pg_locks held
                  JOIN pg_locks pending USING (locktype,database,classid,objid,objsubid)
                  WHERE held.pid=$1 AND held.locktype='advisory'
                    AND held.granted AND NOT pending.granted)",
            )
            .bind(holder)
            .fetch_one(&database)
            .await
            .unwrap();
            if waiting {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("old poll should authenticate and wait for admission");
    let rotate = "/v1/projects/grant-primary/executor/grant/2/token";
    let rotated = format!("pxe_{REPLACEMENT}");
    for _ in 0..2 {
        tokio::time::timeout(
            Duration::from_secs(5),
            call(
                &app,
                "PUT",
                rotate,
                ADMIN,
                json!({"token":rotated}),
                StatusCode::NO_CONTENT,
            ),
        )
        .await
        .expect("rotation should not wait for a poll blocked on admission");
    }
    admission.commit().await.unwrap();
    old_poll.await.unwrap();
    call(&app, "POST", check_path, &replacement, check, StatusCode::UNAUTHORIZED).await;
    assert_eq!(
        call(&app, "GET", presence, ADMIN, Value::Null, StatusCode::OK).await,
        json!({"state":"awaiting_connection","lastPollAtMs":null})
    );
    call(
        &app,
        "POST",
        poll_path,
        &rotated,
        json!({"executorId":"fixture","localInstance":"c".repeat(32)}),
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "PUT",
        rotate,
        ADMIN,
        json!({"token":format!("pxe_{}", "ff".repeat(32))}),
        StatusCode::CONFLICT,
    )
    .await;
    let reconnected = call(&app, "POST", poll_path, &rotated, poll, StatusCode::OK).await;
    assert_eq!(reconnected["tasks"][0]["id"], implementation["id"]);
    assert_eq!(
        call(&app, "GET", presence, ADMIN, Value::Null, StatusCode::OK).await["state"],
        "online"
    );
    call(
        &app,
        "PUT",
        replace,
        ADMIN,
        replacement_body,
        StatusCode::CONFLICT,
    )
    .await;
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn project_executor_presence_uses_only_the_bound_authenticated_poller() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let config = json!({"executor-project":{"executorId":"fixture","token":GRANT}}).to_string();
    let open = || async {
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .with_implementation_executors(&config)
            .unwrap()
            .router()
    };
    let app = open().await;
    for project in ["executor-project", "no-executor"] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}"),
            ADMIN,
            json!({"name":project}),
            StatusCode::CREATED,
        )
        .await;
    }
    let path = "/v1/projects/executor-project/executor";
    let status = |state| json!({"state":state,"lastPollAtMs":null});
    assert_eq!(
        call(
            &app,
            "GET",
            "/v1/projects/no-executor/executor",
            ADMIN,
            Value::Null,
            StatusCode::OK
        )
        .await,
        status("unconfigured")
    );
    assert_eq!(
        call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await,
        status("awaiting_connection")
    );
    call(
        &app,
        "GET",
        path,
        GRANT,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let poll_path = "/v1/project-executor/executor-project/poll";
    let poll_request = json!({"executorId":"fixture","localInstance":"a".repeat(32)});
    call(
        &app,
        "POST",
        poll_path,
        OTHER,
        poll_request.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    assert_eq!(
        call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await,
        status("awaiting_connection")
    );
    let polled = call(
        &app,
        "POST",
        poll_path,
        GRANT,
        poll_request.clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(polled["tasks"], json!([]));
    let online = call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(online["state"], "online");
    assert!(online["lastPollAtMs"].as_i64().is_some());
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query("UPDATE pika_implementation_executor_bindings SET last_poll_at=clock_timestamp()-interval '3 minutes' WHERE project='executor-project'")
        .execute(&pool).await.unwrap();
    call(
        &app,
        "POST",
        poll_path,
        GRANT,
        json!({"executorId":"fixture","localInstance":"b".repeat(32)}),
        StatusCode::CONFLICT,
    )
    .await;
    drop(app);
    let app = open().await;
    assert_eq!(
        call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await["state"],
        "stale"
    );
    call(&app, "POST", poll_path, GRANT, poll_request, StatusCode::OK).await;
    assert_eq!(
        call(&app, "GET", path, ADMIN, Value::Null, StatusCode::OK).await["state"],
        "online"
    );
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn implementation_concurrency_is_shared_across_projects_and_survives_restart() {
    struct Executor {
        project: &'static str,
        token: &'static str,
        instance: String,
    }

    impl Executor {
        async fn poll(&self, app: &Router) -> Vec<Value> {
            call(
                app,
                "POST",
                &format!("/v1/project-executor/{}/poll", self.project),
                self.token,
                json!({"executorId":"solver","localInstance":self.instance}),
                StatusCode::OK,
            )
            .await["tasks"]
                .as_array()
                .unwrap()
                .clone()
        }

        async fn sync(
            &self,
            app: &Router,
            id: &str,
            after: i64,
            events: Value,
            observation: Value,
            action: Option<&Value>,
        ) {
            let mut body = json!({
                "executorId":"solver","localInstance":self.instance,
                "after":after,"events":events,"observation":observation,
            });
            if let Some(action) = action {
                body["actionId"] = action["id"].clone();
            }
            call(
                app,
                "POST",
                &format!("/v1/project-executor/{}/{id}/sync", self.project),
                self.token,
                body,
                StatusCode::NO_CONTENT,
            )
            .await;
        }

        async fn submit(&self, app: &Router, request: &str) -> String {
            call(
                app,
                "POST",
                "/v1/tasks",
                ADMIN,
                json!({"project":self.project,"requestId":request,"outcome":"Implement the change."}),
                StatusCode::ACCEPTED,
            )
            .await["id"]
                .as_str()
                .unwrap()
                .to_owned()
        }
    }

    let executors = [
        Executor {
            project: "concurrency-north",
            token: GRANT,
            instance: "1".repeat(32),
        },
        Executor {
            project: "concurrency-south",
            token: OTHER,
            instance: "2".repeat(32),
        },
    ];
    let config = json!({
        executors[0].project: {"executorId":"solver","token":executors[0].token},
        executors[1].project: {"executorId":"solver","token":executors[1].token},
    })
    .to_string();
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let open = || async {
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .with_implementation_executors(&config)
            .unwrap()
            .with_implementation_concurrency(1)
            .unwrap()
            .router()
    };
    let app = open().await;
    for executor in &executors {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{}", executor.project),
            ADMIN,
            json!({"name":executor.project}),
            StatusCode::CREATED,
        )
        .await;
    }
    let ids = [
        executors[0].submit(&app, "concurrency-task-north").await,
        executors[1].submit(&app, "concurrency-task-south").await,
    ];
    let replica = open().await;
    let (north, south) = tokio::join!(executors[0].poll(&app), executors[1].poll(&replica));
    assert_eq!(north.len() + south.len(), 1);
    let (winner, first_assignment) = if north.is_empty() {
        (1, south)
    } else {
        (0, north)
    };
    let (first, second) = (&executors[winner], &executors[1 - winner]);
    let (first_id, second_id) = (&ids[winner], &ids[1 - winner]);
    assert_eq!(first_assignment[0]["id"], first_id.as_str());
    let second_path = format!("/v1/tasks/{second_id}");
    assert_eq!(
        call(&app, "GET", &second_path, ADMIN, Value::Null, StatusCode::OK).await["queueBlock"],
        json!({"reason":"implementation_capacity"}),
    );
    let public = call(
        &app,
        "GET",
        &format!("/v1/tasks/{first_id}"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    let trace = public["traceId"].as_str().unwrap();
    assert_ne!(
        first_assignment[0]["localRequest"]["requestId"],
        format!("central-{trace}")
    );
    let resume_token = first_assignment[0]["resumeToken"].as_str().unwrap();
    assert_eq!(resume_token.len(), 64);
    assert!(
        resume_token
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    );
    assert_eq!(first.poll(&app).await, first_assignment);

    drop(replica);
    drop(app);
    let app = open().await;
    assert_eq!(first.poll(&app).await, first_assignment);
    assert!(second.poll(&app).await.is_empty());

    let undispatched_id = second.submit(&app, "concurrency-never-dispatched").await;
    let cancelled = call(
        &app,
        "POST",
        &format!("/v1/tasks/{undispatched_id}/cancel"),
        ADMIN,
        json!({}),
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(cancelled["state"], "cancelled");
    assert!(second.poll(&app).await.is_empty());

    let running = json!({"phase":"delegated","state":"running"});
    let waiting = json!({
        "phase":"waiting","state":"waiting",
        "question":{"id":"concurrency-question","question":"Proceed?","reason":"Ask the operator."}
    });
    let mut protected_waiting = waiting.clone();
    protected_waiting["resumeProtected"] = json!(true);
    let pause_events = json!([
        {"cursor":1,"phase":"delegated","state":"running"},
        {"cursor":2,"phase":"waiting","state":"waiting"}
    ]);
    first
        .sync(&app, first_id, 0, pause_events.clone(), waiting, None)
        .await;
    assert!(second.poll(&app).await.is_empty());
    let public_waiting = call(
        &app,
        "GET",
        &format!("/v1/tasks/{first_id}"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(public_waiting["state"], "waiting");
    assert!(public_waiting.get("resumeToken").is_none());
    assert_eq!(
        public_waiting["clarifications"],
        json!([{
            "id":"concurrency-question","question":"Proceed?","reason":"Ask the operator.","answer":null
        }])
    );
    let mut changed_question = protected_waiting.clone();
    changed_question["question"]["question"] = json!("Replace the saved question?");
    call(&app, "POST", &format!("/v1/project-executor/{}/{first_id}/sync", first.project), first.token,
        json!({"executorId":"solver","localInstance":first.instance,"after":2,"events":[],"observation":changed_question}),
        StatusCode::CONFLICT).await;
    first
        .sync(
            &app,
            first_id,
            2,
            json!([]),
            protected_waiting.clone(),
            None,
        )
        .await;
    let local_cancel_id = first.submit(&app, "concurrency-local-cancel").await;
    assert!(
        first
            .poll(&app)
            .await
            .iter()
            .any(|task| task["id"] == local_cancel_id)
    );
    first
        .sync(
            &app,
            &local_cancel_id,
            0,
            pause_events,
            protected_waiting.clone(),
            None,
        )
        .await;
    let admitted = second.poll(&app).await;
    assert_eq!(admitted.len(), 1);
    assert_eq!(admitted[0]["id"], second_id.as_str());
    assert!(call(&app, "GET", &second_path, ADMIN, Value::Null, StatusCode::OK).await.get("queueBlock").is_none());
    assert_ne!(admitted[0]["resumeToken"], resume_token);
    second
        .sync(
            &app,
            second_id,
            0,
            json!([{"cursor":1,"phase":"delegated","state":"running"}]),
            running.clone(),
            None,
        )
        .await;

    for id in [first_id, &local_cancel_id] {
        call(
            &app,
            "POST",
            &format!("/v1/tasks/{id}/answer"),
            ADMIN,
            json!({"questionId":"concurrency-question","answer":"Proceed."}),
            StatusCode::ACCEPTED,
        )
        .await;
    }
    let blocked = first.poll(&app).await;
    assert_eq!(blocked.len(), 2);
    for id in [first_id, &local_cancel_id] {
        assert!(
            blocked
                .iter()
                .any(|task| task["id"] == id.as_str() && task["action"].is_null())
        );
    }
    first
        .sync(
            &app,
            &local_cancel_id,
            2,
            json!([{"cursor":3,"phase":"cancelled","state":"cancelled"}]),
            json!({"phase":"cancelled","state":"cancelled"}),
            None,
        )
        .await;
    let locally_cancelled = call(
        &app,
        "GET",
        &format!("/v1/tasks/{local_cancel_id}"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(locally_cancelled["state"], "cancelled");
    assert_eq!(locally_cancelled["answerPending"], false);
    assert!(locally_cancelled.get("question").is_none());
    assert_eq!(
        locally_cancelled["clarifications"],
        json!([{
            "id":"concurrency-question","question":"Proceed?","reason":"Ask the operator.","answer":"Proceed."
        }])
    );

    call(
        &app,
        "POST",
        &format!("/v1/project-executor/{}/{first_id}/sync", first.project),
        first.token,
        json!({
            "executorId":"solver","localInstance":first.instance,"after":2,
            "events":[{"cursor":3,"phase":"delegated","state":"running"}],
            "observation":running,
        }),
        StatusCode::CONFLICT,
    )
    .await;

    let cancelling = call(
        &app,
        "POST",
        &format!("/v1/tasks/{second_id}/cancel"),
        ADMIN,
        json!({}),
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(cancelling["state"], "running");
    assert!(
        first
            .poll(&app)
            .await
            .iter()
            .all(|task| task["action"].is_null())
    );
    let assigned = second.poll(&app).await;
    assert_eq!(assigned[0]["action"]["kind"], "cancel");
    second
        .sync(
            &app,
            second_id,
            1,
            json!([{"cursor":2,"phase":"cancelled","state":"cancelled"}]),
            json!({"phase":"cancelled","state":"cancelled"}),
            Some(&assigned[0]["action"]),
        )
        .await;

    let answer_assignment = first.poll(&app).await;
    assert_eq!(answer_assignment.len(), 1);
    assert_eq!(answer_assignment[0]["resumeToken"], resume_token);
    let action = &answer_assignment[0]["action"];
    assert_eq!(action["answer"], "Proceed.");
    let later_id = second.submit(&app, "concurrency-later").await;
    assert!(second.poll(&app).await.is_empty());

    first
        .sync(&app, first_id, 2, json!([]), protected_waiting, None)
        .await;
    assert!(second.poll(&app).await.is_empty());
    assert_eq!(first.poll(&app).await[0]["action"], *action);

    first
        .sync(
            &app,
            first_id,
            2,
            json!([{"cursor":3,"phase":"delegated","state":"running"}]),
            running,
            Some(action),
        )
        .await;
    assert!(second.poll(&app).await.is_empty());
    first
        .sync(
            &app,
            first_id,
            3,
            json!([{"cursor":4,"phase":"failed","state":"failed"}]),
            json!({"phase":"failed","state":"failed"}),
            None,
        )
        .await;
    let later = second.poll(&app).await;
    assert_eq!(later.len(), 1);
    assert_eq!(later[0]["id"], later_id);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn verification_artifact_publication_is_bound_to_the_assigned_check() {
    use sha2::{Digest, Sha256};

    const PROJECT: &str = "verification-artifacts";
    const INSTANCE: &str = "11111111111111111111111111111111";
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_implementation_executors(
            &json!({PROJECT:{"executorId":"solver","token":GRANT}}).to_string(),
        )
        .unwrap()
        .router();
    call(
        &app,
        "PUT",
        &format!("/v1/projects/{PROJECT}"),
        ADMIN,
        json!({"name":"Verification artifacts"}),
        StatusCode::CREATED,
    )
    .await;
    let id = call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        json!({"project":PROJECT,"requestId":"verification-artifact","outcome":"Verify a candidate."}),
        StatusCode::ACCEPTED,
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let executor_path = format!("/v1/project-executor/{PROJECT}");
    let assignment = call(
        &app,
        "POST",
        &format!("{executor_path}/poll"),
        GRANT,
        json!({"executorId":"solver","localInstance":INSTANCE}),
        StatusCode::OK,
    )
    .await;
    assert_eq!(assignment["verificationArtifacts"], true);
    let local_request = assignment["tasks"][0]["localRequest"]["requestId"]
        .as_str()
        .unwrap();
    let policy =
        json!({"checks":[],"executables":[],"linuxRunner":null,"linuxRunnerIdentity":null});
    let policy_sha256 = hex::encode(Sha256::digest(policy.to_string().as_bytes()));
    let mut check = json!({
        "id":"contract","status":"passed","attempt":1,"startedAtMs":20,"durationMs":15,
        "revision":"a".repeat(40),"resultTree":"b".repeat(40),"patchSha256":"c".repeat(64)
    });
    let bytes = json!({
        "version":1,"taskId":format!("task-{local_request}"),"check":check,
        "policy":{"sha256":policy_sha256,"definition":policy},
        "execution":{"stdout":{"encoding":"utf-8","data":"Private check bytes","truncated":false},
            "stderr":{"encoding":"utf-8","data":"","truncated":false}}
    })
    .to_string();
    let sha256 = hex::encode(Sha256::digest(bytes.as_bytes()));
    check["artifact"] = json!({"sha256":sha256,"sizeBytes":bytes.len()});
    let sync = |check: &Value| {
        json!({
            "executorId":"solver","localInstance":INSTANCE,"after":0,
            "events":[{"cursor":1,"phase":"delegated","state":"running"}],
            "observation":{"phase":"delegated","state":"running",
                "revision":"a".repeat(40),"resultTree":"b".repeat(40),"patchSha256":"c".repeat(64),
                "implementationVerification":{"policySha256":policy_sha256,"requiredChecks":["contract"],"checks":[check]}}
        })
    };
    let sync_path = format!("{executor_path}/{id}/sync");
    call(
        &app,
        "POST",
        &sync_path,
        GRANT,
        sync(&check),
        StatusCode::CONFLICT,
    )
    .await;
    let read = format!("/v1/tasks/{id}/verification-artifacts/{sha256}");
    let upload = format!("{executor_path}/{id}/verification-artifacts/{sha256}");
    for (token, instance, body, expected) in [
        (OTHER, INSTANCE, bytes.as_str(), StatusCode::UNAUTHORIZED),
        (
            GRANT,
            "22222222222222222222222222222222",
            bytes.as_str(),
            StatusCode::CONFLICT,
        ),
        (GRANT, INSTANCE, "{}", StatusCode::BAD_REQUEST),
        (GRANT, INSTANCE, bytes.as_str(), StatusCode::CREATED),
        (GRANT, INSTANCE, bytes.as_str(), StatusCode::NO_CONTENT),
    ] {
        let request = Request::builder()
            .method("PUT")
            .uri(&upload)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .header("x-pika-executor-id", "solver")
            .header("x-pika-project-instance", instance)
            .body(Body::from(body.to_owned()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), expected, "upload {upload}");
    }
    call(
        &app,
        "GET",
        &read,
        ADMIN,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;
    let mut mismatched = check.clone();
    mismatched["attempt"] = json!(2);
    call(
        &app,
        "POST",
        &sync_path,
        GRANT,
        sync(&mismatched),
        StatusCode::BAD_REQUEST,
    )
    .await;
    call(
        &app,
        "POST",
        &sync_path,
        GRANT,
        sync(&check),
        StatusCode::NO_CONTENT,
    )
    .await;
    let mut older_executor = sync(&check);
    older_executor["after"] = json!(1);
    older_executor["events"][0]["cursor"] = json!(2);
    older_executor["observation"]["implementationVerification"]["checks"][0]
        .as_object_mut()
        .unwrap()
        .remove("artifact");
    call(
        &app,
        "POST",
        &sync_path,
        GRANT,
        older_executor,
        StatusCode::NO_CONTENT,
    )
    .await;
    assert_eq!(
        call(&app, "GET", &read, ADMIN, Value::Null, StatusCode::OK).await,
        serde_json::from_str::<Value>(&bytes).unwrap()
    );
    let events = call(
        &app,
        "GET",
        &format!("/v1/tasks/{id}/events"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert!(!events.to_string().contains("Private check bytes"));
    assert!(!events.to_string().contains(&sha256));
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn implementation_remote_review_is_bound_to_its_executor_and_parent_task() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sha2::{Digest, Sha256};

    struct Executor<'a> {
        project: &'a str,
        token: &'a str,
        instance: &'a str,
    }

    impl Executor<'_> {
        async fn assign(&self, app: &Router, request_id: &str) -> String {
            let submitted = call(
                app,
                "POST",
                "/v1/tasks",
                ADMIN,
                json!({"project":self.project,"requestId":request_id,"outcome":"Review the implementation.",
                    "criteria":["Check the implementation and its result. ".repeat(15)]}),
                StatusCode::ACCEPTED,
            )
            .await;
            let id = submitted["id"].as_str().unwrap().to_owned();
            let assignments = call(
                app,
                "POST",
                &format!("/v1/project-executor/{}/poll", self.project),
                self.token,
                json!({"executorId":"solver","localInstance":self.instance}),
                StatusCode::OK,
            )
            .await;
            assert!(
                assignments["tasks"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|task| task["id"] == id)
            );
            id
        }

        async fn sync(
            &self,
            app: &Router,
            id: &str,
            cursor: i64,
            observation: Value,
            status: StatusCode,
        ) {
            call(
                app,
                "POST",
                &format!("/v1/project-executor/{}/{id}/sync", self.project),
                self.token,
                json!({"executorId":"solver","localInstance":self.instance,
                    "after":cursor - 1,
                    "events":[{"cursor":cursor,"phase":observation["phase"],"state":observation["state"]}],
                    "observation":observation}),
                status,
            )
            .await;
        }

        async fn review(
            &self,
            app: &Router,
            id: &str,
            executor_id: &str,
            manifest: Option<&str>,
            expected: StatusCode,
        ) -> Value {
            let method = if manifest.is_some() { "PUT" } else { "GET" };
            let path = format!("/v1/project-executor/{}/{id}/remote-review", self.project);
            let request = Request::builder()
                .method(method)
                .uri(&path)
                .header("authorization", format!("Bearer {}", self.token))
                .header("content-type", "application/json")
                .header("x-pika-executor-id", executor_id)
                .header("x-pika-project-instance", self.instance)
                .body(Body::from(manifest.unwrap_or_default().to_owned()))
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            let actual = response.status();
            let bytes = response.into_body().collect().await.unwrap().to_bytes();
            assert_eq!(
                actual,
                expected,
                "{method} {path}: {}",
                String::from_utf8_lossy(&bytes)
            );
            if expected.is_success() {
                serde_json::from_slice(&bytes).unwrap()
            } else {
                Value::Null
            }
        }
    }

    let allowed = Executor {
        project: "remote-review-project",
        token: GRANT,
        instance: "11111111111111111111111111111111",
    };
    let foreign = Executor {
        project: "remote-review-foreign",
        token: OTHER,
        instance: "22222222222222222222222222222222",
    };
    let disabled = Executor {
        project: "remote-review-disabled",
        token: REPLACEMENT,
        instance: "33333333333333333333333333333333",
    };
    let config = json!({
        allowed.project: { "executorId":"solver", "token":allowed.token, "remoteReviewWorkflows":["review"] },
        foreign.project: { "executorId":"solver", "token":foreign.token, "remoteReviewWorkflows":["review"] },
        disabled.project: { "executorId":"solver", "token":disabled.token }
    });
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_implementation_executors(&config.to_string())
        .unwrap();
    let app = service.router();
    for executor in [&allowed, &foreign, &disabled] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{}", executor.project),
            ADMIN,
            json!({"name":executor.project}),
            StatusCode::CREATED,
        )
        .await;
    }
    let parent = allowed.assign(&app, "remote-review-parent").await;
    let denied_parent = disabled.assign(&app, "remote-review-denied").await;
    let unrelated_parent = foreign.assign(&app, "remote-review-other").await;
    let revision = "a".repeat(40);
    let snapshot = |revision: &str| {
        json!({"version":1,"revision":revision,"files":[
            {"path":"src/value.txt","mode":"100644","contentBase64":"MQo="}
        ]})
        .to_string()
    };
    let manifest = snapshot(&revision);
    let patch = concat!(
        "diff --git a/src/value.txt b/src/value.txt\n",
        "--- a/src/value.txt\n",
        "+++ b/src/value.txt\n",
        "@@ -1 +1 @@\n",
        "-1\n+2\n"
    );
    let observation = json!({
        "phase":"delegated","state":"running","remoteReviewRequested":true,
        "revision":revision,"resultTree":"b".repeat(40),"patchSha256":hex::encode(Sha256::digest(patch)),
        "resultDiff":patch,
        "implementationReviewPlan":{"name":"review","concurrency":2,"slots":[
            {"id":"correctness","role":"correctness"},{"id":"tests","role":"tests"}
        ]},
    });

    let mut no_remote_request = observation.clone();
    no_remote_request
        .as_object_mut()
        .unwrap()
        .remove("remoteReviewRequested");
    foreign
        .sync(
            &app,
            &unrelated_parent,
            1,
            no_remote_request,
            StatusCode::NO_CONTENT,
        )
        .await;
    foreign
        .review(
            &app,
            &unrelated_parent,
            "solver",
            Some(&manifest),
            StatusCode::CONFLICT,
        )
        .await;
    let mut bad_digest = observation.clone();
    bad_digest["patchSha256"] = json!("0".repeat(64));
    foreign
        .sync(
            &app,
            &unrelated_parent,
            2,
            bad_digest,
            StatusCode::NO_CONTENT,
        )
        .await;
    foreign
        .review(
            &app,
            &unrelated_parent,
            "solver",
            Some(&manifest),
            StatusCode::CONFLICT,
        )
        .await;
    allowed
        .review(
            &app,
            &parent,
            "solver",
            Some(&manifest),
            StatusCode::CONFLICT,
        )
        .await;
    allowed
        .sync(
            &app,
            &parent,
            1,
            observation.clone(),
            StatusCode::NO_CONTENT,
        )
        .await;
    let commit = "d".repeat(40);
    call(
        &app,
        "POST",
        &format!("/v1/project-executor/{}/{parent}/sync", allowed.project),
        allowed.token,
        json!({
            "executorId":"solver","localInstance":allowed.instance,"after":1,
            "events":[{"cursor":2,"phase":"completed","state":"succeeded","commitSha":commit}],
            "observation":{"phase":"completed","state":"succeeded","commitSha":commit},
        }),
        StatusCode::CONFLICT,
    )
    .await;
    disabled
        .sync(
            &app,
            &denied_parent,
            1,
            observation.clone(),
            StatusCode::NO_CONTENT,
        )
        .await;
    disabled
        .review(
            &app,
            &denied_parent,
            "solver",
            Some(&manifest),
            StatusCode::FORBIDDEN,
        )
        .await;
    Executor {
        token: ADMIN,
        ..allowed
    }
    .review(
        &app,
        &parent,
        "solver",
        Some(&manifest),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    allowed
        .review(
            &app,
            &parent,
            "different-executor",
            Some(&manifest),
            StatusCode::UNAUTHORIZED,
        )
        .await;
    Executor {
        instance: foreign.instance,
        ..allowed
    }
    .review(
        &app,
        &parent,
        "solver",
        Some(&manifest),
        StatusCode::CONFLICT,
    )
    .await;
    foreign
        .review(&app, &parent, "solver", None, StatusCode::NOT_FOUND)
        .await;
    allowed
        .review(
            &app,
            &parent,
            "solver",
            Some(&snapshot(&"c".repeat(40))),
            StatusCode::CONFLICT,
        )
        .await;

    let child = allowed
        .review(
            &app,
            &parent,
            "solver",
            Some(&manifest),
            StatusCode::CREATED,
        )
        .await;
    let child_id = child["id"].as_str().unwrap();
    assert_ne!(child_id, parent);
    assert_eq!(
        allowed
            .review(&app, &parent, "solver", Some(&manifest), StatusCode::OK)
            .await,
        child
    );
    assert_eq!(
        allowed
            .review(&app, &parent, "solver", None, StatusCode::OK)
            .await,
        child
    );
    let changed = format!("{manifest}\n");
    allowed
        .review(
            &app,
            &parent,
            "solver",
            Some(&changed),
            StatusCode::CONFLICT,
        )
        .await;
    foreign
        .review(&app, &parent, "solver", None, StatusCode::NOT_FOUND)
        .await;
    assert!(
        child
            .as_object()
            .unwrap()
            .keys()
            .all(|key| matches!(key.as_str(), "id" | "phase" | "findings" | "error"))
    );

    let public_path = format!("/v1/tasks/{parent}");
    let mut changed_candidate = observation.clone();
    let changed_patch = patch.replace("+2", "+3");
    changed_candidate["patchSha256"] = json!(hex::encode(Sha256::digest(&changed_patch)));
    changed_candidate["resultDiff"] = json!(changed_patch);
    changed_candidate["resultTree"] = json!("c".repeat(40));
    let mut changed_plan = observation.clone();
    changed_plan["implementationReviewPlan"]["name"] = json!("other-review");
    for update in [changed_candidate, changed_plan] {
        allowed
            .sync(&app, &parent, 2, update, StatusCode::CONFLICT)
            .await;
    }
    let detail = call(
        &app,
        "GET",
        &public_path,
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        detail["remoteReview"],
        json!({"id":child_id,"phase":child["phase"]})
    );
    assert_eq!(detail["state"], "running");
    assert!(detail["commitSha"].is_null());
    for field in [
        "revision",
        "resultTree",
        "resultDiff",
        "patchSha256",
        "implementationReviewPlan",
    ] {
        assert_eq!(detail[field], observation[field], "{field}");
    }
    let review = call(
        &app,
        "GET",
        &format!("/v1/tasks/{child_id}"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(review["project"], allowed.project);
    assert_eq!(review["revision"], revision);
    assert_eq!(review["workflow"], "review");
    assert_eq!(review["traceId"], detail["traceId"]);
    assert_eq!(
        review["sourceSnapshotSha256"],
        hex::encode(Sha256::digest(manifest.as_bytes()))
    );

    call(
        &app,
        "PUT",
        "/v1/admin/devices/remote-review-device",
        ADMIN,
        json!({"enrollment_token":"f".repeat(64),"projects":[allowed.project],"profiles":["orchestrator"],"capacity":1}),
        StatusCode::CREATED,
    ).await;
    call(
        &app,
        "POST",
        "/v1/devices/remote-review-device/enroll",
        &"f".repeat(64),
        json!({"credential":DEVICE}),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let active = call(
        &app,
        "POST",
        "/v1/devices/remote-review-device/claim",
        DEVICE,
        json!({"worker":"planner","profiles":["orchestrator"],"capacity":1}),
        StatusCode::OK,
    )
    .await;
    assert!(active["key"]["job"].is_string());
    let input: Value = serde_json::from_slice(
        &STANDARD
            .decode(
                active["job"]["input"]["artifact"]["content_base64"]
                    .as_str()
                    .unwrap(),
            )
            .unwrap(),
    )
    .unwrap();
    assert_eq!(input["phase"], "plan");
    assert_eq!(input["revision"], revision);
    assert_eq!(input["traceId"], detail["traceId"]);

    let cancelling = call(
        &app,
        "POST",
        &format!("{public_path}/cancel"),
        ADMIN,
        json!({}),
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(cancelling["state"], "running");
    service.advance_reviews().await.unwrap();
    let child = allowed
        .review(&app, &parent, "solver", None, StatusCode::OK)
        .await;
    assert_eq!(child["phase"], "cancelling");
    let cancelled = json!({"phase":"cancelled","state":"cancelled"});
    allowed
        .sync(&app, &parent, 2, cancelled.clone(), StatusCode::CONFLICT)
        .await;
    call(
        &app,
        "POST",
        "/v1/devices/remote-review-device/cleanup",
        DEVICE,
        active["key"].clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let child = allowed
        .review(&app, &parent, "solver", None, StatusCode::OK)
        .await;
    assert_eq!(child, json!({"id":child_id,"phase":"awaiting-resume"}));
    allowed
        .sync(&app, &parent, 2, cancelled, StatusCode::NO_CONTENT)
        .await;
    let detail = call(
        &app,
        "GET",
        &public_path,
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(detail["state"], "cancelled");
    assert_eq!(
        detail["remoteReview"],
        json!({"id":child_id,"phase":"cancelled"})
    );
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn implementation_and_device_claims_share_capacity_across_replicas() {
    use sha2::{Digest, Sha256};

    async fn remote_review(
        app: &Router,
        path: &str,
        instance: &str,
        manifest: Option<&str>,
        status: StatusCode,
    ) -> Value {
        let request = Request::builder()
            .method(if manifest.is_some() { "PUT" } else { "GET" })
            .uri(path)
            .header("authorization", format!("Bearer {GRANT}"))
            .header("content-type", "application/json")
            .header("x-pika-executor-id", "quota-executor")
            .header("x-pika-project-instance", instance)
            .body(Body::from(manifest.unwrap_or_default().to_owned()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let actual = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(
            actual,
            status,
            "{path}: {}",
            String::from_utf8_lossy(&bytes)
        );
        serde_json::from_slice(&bytes).unwrap()
    }

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let project = "shared-capacity-project";
    let config = json!({
        project: {"executorId":"quota-executor","token":GRANT,"remoteReviewWorkflows":["review"]}
    })
    .to_string();
    let open = || async {
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .with_implementation_executors(&config)
            .unwrap()
            .with_implementation_concurrency(1)
            .unwrap()
            .with_execution_concurrency(1)
            .unwrap()
    };
    let first = open().await;
    let primary = first.router();
    let replica = open().await.router();
    let project_path = format!("/v1/projects/{project}");
    call(
        &primary,
        "PUT",
        &project_path,
        ADMIN,
        json!({"name":"Shared capacity"}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &primary,
        "PUT",
        "/v1/admin/devices/shared-capacity-device",
        ADMIN,
        json!({"enrollment_token":OTHER,"projects":[project],"profiles":["standalone","orchestrator"],"capacity":2}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &primary,
        "POST",
        "/v1/devices/shared-capacity-device/enroll",
        OTHER,
        json!({"credential":DEVICE}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let claim = "/v1/devices/shared-capacity-device/claim";
    let complete = "/v1/devices/shared-capacity-device/complete";
    let worker = |profile: &str| json!({"worker":profile,"profiles":[profile],"capacity":2});
    for id in ["quota-first", "quota-next"] {
        call(
            &primary,
            "POST",
            "/v1/jobs",
            ADMIN,
            json!({"id":id,"project":project,"profile":"standalone","input":{},"max_attempts":1}),
            StatusCode::CREATED,
        )
        .await;
    }
    let lease = call(
        &replica,
        "POST",
        claim,
        DEVICE,
        worker("standalone"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(lease["job"]["id"], "quota-first");
    let task = call(
        &primary,
        "POST",
        "/v1/tasks",
        ADMIN,
        json!({"project":project,"requestId":"quota-work","outcome":"Implement with Device review."}),
        StatusCode::ACCEPTED,
    )
    .await;
    let id = task["id"].as_str().unwrap();
    let instance = "5".repeat(32);
    let executor_path = format!("/v1/project-executor/{project}");
    let poll = format!("{executor_path}/poll");
    let poll_body = json!({"executorId":"quota-executor","localInstance":instance});
    let blocked = call(
        &primary,
        "POST",
        &poll,
        GRANT,
        poll_body.clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(blocked["tasks"], json!([]));
    let task_path = format!("/v1/tasks/{id}");
    assert_eq!(
        call(&primary, "GET", &task_path, ADMIN, Value::Null, StatusCode::OK).await["queueBlock"],
        json!({"reason":"shared_capacity"}),
    );

    let database = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query("UPDATE pika_queue_attempts SET expires_at = clock_timestamp() WHERE job_id = $1")
        .bind(lease["key"]["job"].as_str().unwrap())
        .execute(&database)
        .await
        .unwrap();
    assert!(call(&primary, "GET", &task_path, ADMIN, Value::Null, StatusCode::OK).await.get("queueBlock").is_none());
    let expired_state: String = sqlx::query_scalar("SELECT state FROM pika_queue_attempts WHERE job_id=$1")
        .bind(lease["key"]["job"].as_str().unwrap()).fetch_one(&database).await.unwrap();
    assert_eq!(expired_state, "leased");
    let admitted = call(
        &replica,
        "POST",
        &poll,
        GRANT,
        poll_body.clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(admitted["tasks"][0]["id"], id);
    call(
        &primary,
        "POST",
        claim,
        DEVICE,
        worker("standalone"),
        StatusCode::NO_CONTENT,
    )
    .await;

    let revision = "e".repeat(40);
    let patch =
        "diff --git a/example b/example\n--- a/example\n+++ b/example\n@@ -1 +1 @@\n-1\n+2\n";
    let observation = json!({
        "phase":"delegated","state":"running","remoteReviewRequested":true,
        "revision":revision,"resultTree":"f".repeat(40),"resultDiff":patch,
        "patchSha256":hex::encode(Sha256::digest(patch)),
        "implementationReviewPlan":{"name":"review","concurrency":2,"slots":[
            {"id":"correctness","role":"correctness"},{"id":"tests","role":"tests"}
        ]},
        "implementationVerification":{
            "policySha256":"a".repeat(64),"requiredChecks":["format"],"checks":[],
        },
    });
    let sync = format!("{executor_path}/{id}/sync");
    call(
        &replica,
        "POST",
        &sync,
        GRANT,
        json!({"executorId":"quota-executor","localInstance":instance,"after":0,
              "events":[{"cursor":1,"phase":"delegated","state":"running"}],
              "observation":observation}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &primary,
        "POST",
        claim,
        DEVICE,
        worker("standalone"),
        StatusCode::NO_CONTENT,
    )
    .await;
    let remote_path = format!("{executor_path}/{id}/remote-review");
    let manifest = json!({"version":1,"revision":revision,"files":[]}).to_string();
    let linked = remote_review(
        &primary,
        &remote_path,
        &instance,
        Some(&manifest),
        StatusCode::CREATED,
    )
    .await;
    assert_eq!(linked["phase"], "planning");
    let child_id = linked["id"].as_str().unwrap();
    let execution_slot = || {
        sqlx::query_scalar::<_, bool>(
            "SELECT execution_slot FROM pika_implementation_tasks WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&database)
    };
    assert!(!execution_slot().await.unwrap());
    let mut legacy = database.begin().await.unwrap();
    sqlx::query("UPDATE pika_implementation_tasks SET execution_slot = true WHERE id = $1")
        .bind(id)
        .execute(&mut *legacy)
        .await
        .unwrap();
    let version = sqlx::query("DELETE FROM pika_review_migrations WHERE version = 18")
        .execute(&mut *legacy)
        .await
        .unwrap();
    assert_eq!(version.rows_affected(), 1);
    legacy.commit().await.unwrap();
    assert!(execution_slot().await.unwrap());
    drop(replica);
    let replica = open().await.router();
    assert!(!execution_slot().await.unwrap());
    first.advance_reviews().await.unwrap();
    let planner = call(
        &replica,
        "POST",
        claim,
        DEVICE,
        worker("orchestrator"),
        StatusCode::OK,
    )
    .await;
    call(
        &primary,
        "POST",
        claim,
        DEVICE,
        worker("standalone"),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &primary,
        "POST",
        complete,
        DEVICE,
        json!({"key":planner["key"],"result":{"state":"failed","output":{"reason":"planner declined"}}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    first.advance_reviews().await.unwrap();
    let next = call(
        &replica,
        "POST",
        claim,
        DEVICE,
        worker("standalone"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(next["job"]["id"], "quota-next");

    let public_path = format!("/v1/tasks/{id}");
    let task = call(
        &primary,
        "GET",
        &public_path,
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        task["remoteReview"],
        json!({"id":child_id,"phase":"failed"})
    );
    let awaiting = json!({"id":child_id,"phase":"awaiting-resume"});
    call(
        &primary,
        "POST",
        &poll,
        GRANT,
        poll_body.clone(),
        StatusCode::OK,
    )
    .await;
    for body in [None, Some(manifest.as_str())] {
        let gated = remote_review(&replica, &remote_path, &instance, body, StatusCode::OK).await;
        assert_eq!(gated, awaiting);
    }
    call(
        &primary,
        "POST",
        complete,
        DEVICE,
        json!({"key":next["key"],"result":{"state":"succeeded","output":{}}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let gated = remote_review(&replica, &remote_path, &instance, None, StatusCode::OK).await;
    assert_eq!(gated, awaiting);

    let resumed = call(&replica, "POST", &poll, GRANT, poll_body, StatusCode::OK).await;
    assert_eq!(resumed["tasks"][0]["id"], id);
    for body in [None, Some(manifest.as_str())] {
        let receipt = remote_review(&primary, &remote_path, &instance, body, StatusCode::OK).await;
        assert_eq!(receipt["id"], child_id);
        assert_eq!(receipt["phase"], "failed");
    }
    call(
        &replica,
        "POST",
        "/v1/jobs",
        ADMIN,
        json!({"id":"quota-after-resume","project":project,"profile":"standalone","input":{},"max_attempts":1}),
        StatusCode::CREATED,
    )
    .await;
    call(
        &primary,
        "POST",
        claim,
        DEVICE,
        worker("standalone"),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &replica,
        "POST",
        &sync,
        GRANT,
        json!({"executorId":"quota-executor","localInstance":instance,"after":1,
              "events":[{"cursor":2,"phase":"failed","state":"failed"}],
              "observation":{"phase":"failed","state":"failed"}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let available = call(
        &primary,
        "POST",
        claim,
        DEVICE,
        worker("standalone"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(available["job"]["id"], "quota-after-resume");
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn implementation_attempt_events_are_scoped_and_survive_pagination_and_restart() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let assets = env::temp_dir().join(format!("pika-attempt-journal-web-{}", std::process::id()));
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(
        assets.join("central.html"),
        "<title>Attempt journal</title>",
    )
    .unwrap();
    let config = json!({
        "attempts-project":{"executorId":"attempts","token":GRANT},
        "attempts-foreign":{"executorId":"attempts","token":OTHER},
    })
    .to_string();
    let open = || async {
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .with_workspace_ui(&assets, DEVICE)
            .unwrap()
            .with_implementation_executors(&config)
            .unwrap()
            .router()
    };
    let app = open().await;
    let instances = ["a".repeat(32), "b".repeat(32)];
    let mut tasks = Vec::new();
    for (project, token, instance) in [
        ("attempts-project", GRANT, &instances[0]),
        ("attempts-foreign", OTHER, &instances[1]),
    ] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}"),
            ADMIN,
            json!({"name":project}),
            StatusCode::CREATED,
        )
        .await;
        let mut request =
            json!({"project":project,"requestId":project,"outcome":"Observe execution attempts."});
        if project == "attempts-project" {
            call(
                &app,
                "PUT",
                "/v1/projects/attempts-project/issues/attempt-history",
                ADMIN,
                json!({"title":"Attempt history","description":"Inspect tool runs.","criteria":""}),
                StatusCode::CREATED,
            )
            .await;
            request["issueId"] = json!("attempt-history");
        }
        let task = call(
            &app,
            "POST",
            "/v1/tasks",
            ADMIN,
            request,
            StatusCode::ACCEPTED,
        )
        .await;
        let assignments = call(
            &app,
            "POST",
            &format!("/v1/project-executor/{project}/poll"),
            token,
            json!({"executorId":"attempts","localInstance":instance}),
            StatusCode::OK,
        )
        .await;
        assert_eq!(assignments["tasks"][0]["id"], task["id"]);
        tasks.push(assignments["tasks"][0].clone());
    }

    let id = tasks[0]["id"].as_str().unwrap();
    let local_id = |task: &Value| {
        format!(
            "task-{}",
            task["localRequest"]["requestId"].as_str().unwrap()
        )
    };
    let local = local_id(&tasks[0]);
    let foreign = local_id(&tasks[1]);
    let sync = format!("/v1/project-executor/attempts-project/{id}/sync");
    let submit = |instance: &str, after: i64, events: &[Value]| {
        json!({"executorId":"attempts","localInstance":instance,"after":after,"events":events,
               "observation":{"phase":"delegated","state":"running"}})
    };
    let mut previous = None;
    let mut events = Vec::new();
    for attempt in 0..52 {
        let session = format!("{local}-tests-{attempt:032x}");
        let start = 1_780_000_000_000_i64 + attempt * 20;
        for (offset, state, finished) in [
            (1, "running", None),
            (
                2,
                if attempt == 51 {
                    "succeeded"
                } else {
                    "interrupted"
                },
                Some(start + 10),
            ),
        ] {
            events.push(json!({
                "cursor":attempt * 2 + offset,"kind":"implementation_attempt",
                "phase":"delegated","state":"running",
                "attempt":{"sessionId":session,"role":"tests","slotId":"coverage",
                    "startedAtMs":start,"state":state,"finishedAtMs":finished,"retryOf":previous},
            }));
        }
        previous = Some(session);
    }
    call(
        &app,
        "POST",
        &sync,
        GRANT,
        submit(&instances[0], 0, &events[..2]),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "POST",
        &format!("/v1/project-executor/attempts-foreign/{id}/sync"),
        OTHER,
        submit(&instances[1], 2, &events[2..4]),
        StatusCode::NOT_FOUND,
    )
    .await;
    let source = &events[2];
    let foreign_session = format!("{foreign}-tests-{}", "a".repeat(32));
    for (field, value) in [
        ("sessionId", json!(foreign_session)),
        ("role", json!("correctness")),
        ("retryOf", json!(foreign_session)),
        ("retryOf", source["attempt"]["sessionId"].clone()),
        ("finishedAtMs", source["attempt"]["startedAtMs"].clone()),
    ] {
        let mut invalid = source.clone();
        invalid["attempt"][field] = value;
        call(
            &app,
            "POST",
            &sync,
            GRANT,
            submit(&instances[0], 2, &[invalid]),
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    let polled = call(
        &app,
        "POST",
        "/v1/project-executor/attempts-project/poll",
        GRANT,
        json!({"executorId":"attempts","localInstance":instances[0]}),
        StatusCode::OK,
    )
    .await;
    assert_eq!(polled["tasks"][0]["after"], 2);
    for (after, page) in [(2, &events[2..102]), (102, &events[102..])] {
        call(
            &app,
            "POST",
            &sync,
            GRANT,
            submit(&instances[0], after, page),
            StatusCode::NO_CONTENT,
        )
        .await;
    }

    drop(app);
    let restarted = open().await;
    let path = format!("/v1/tasks/{id}/events");
    call(
        &restarted,
        "GET",
        &path,
        OTHER,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let first = call(&restarted, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
    let first = first["events"].as_array().unwrap();
    assert_eq!(first.len(), 100);
    let second = call(
        &restarted,
        "GET",
        &format!("{path}?after={}", first.last().unwrap()["cursor"]),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    let second = second["events"].as_array().unwrap();
    assert_eq!(second.len(), 5);
    let preserved: Vec<_> = first
        .iter()
        .chain(second)
        .filter(|event| event["kind"] == "implementation_attempt")
        .map(|event| &event["attempt"])
        .collect();
    assert_eq!(preserved.len(), 104);
    assert_eq!(
        preserved,
        events
            .iter()
            .map(|event| &event["attempt"])
            .collect::<Vec<_>>()
    );
    assert_eq!(preserved[1]["state"], "interrupted");
    assert_eq!(preserved[1]["sessionId"], preserved[0]["sessionId"]);
    assert_eq!(preserved[2]["retryOf"], preserved[1]["sessionId"]);
    assert_ne!(preserved[2]["sessionId"], preserved[1]["sessionId"]);

    let session = format!("{local}-tests-{}", "f".repeat(32));
    let running = json!({
        "cursor":105,"kind":"implementation_attempt","phase":"delegated","state":"running",
        "attempt":{"sessionId":session,"role":"tests","slotId":"coverage","startedAtMs":2_000,
                   "state":"running","finishedAtMs":null,"retryOf":null},
    });
    let tool = json!({"name":"read","state":"succeeded","startedAtMs":2_001,"finishedAtMs":2_002});
    let tool_event = |cursor, session: &str| json!({
        "cursor":cursor,"kind":"implementation_tool","phase":"delegated","state":"running",
        "sessionId":session,"tool":tool,"prompt":"private input",
    });
    let mut first_tool = tool_event(106, &session);
    first_tool["tool"]["path"] = json!("private path");
    call(
        &restarted,
        "POST",
        &sync,
        GRANT,
        submit(&instances[0], 104, &[running.clone(), first_tool]),
        StatusCode::NO_CONTENT,
    )
    .await;
    for mut invalid in [tool_event(107, &foreign_session), tool_event(107, &session)] {
        invalid["tool"]["startedAtMs"] = json!(1_999);
        call(
            &restarted,
            "POST",
            &sync,
            GRANT,
            submit(&instances[0], 106, &[invalid]),
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    let mut second_tool = tool_event(107, &session);
    second_tool["tool"]["name"] = json!("write");
    let session_path = format!("/v1/tasks/{id}/sessions/{session}");
    let current = call(
        &restarted, "GET", &session_path, ADMIN, Value::Null, StatusCode::OK,
    )
    .await;
    assert_eq!(current["attempt"]["state"], "running");
    assert_eq!(current["attempt"]["toolSpans"], json!([tool]));
    assert!(current.get("toolEvents").is_none() && current.get("nextToolCursor").is_none());

    let raw_tail = format!("{path}?after={}", second.last().unwrap()["cursor"]);
    let tail = call(&restarted, "GET", &raw_tail, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(tail["events"][0]["kind"], "implementation_attempt");
    let after_attempt = tail["events"][0]["cursor"].as_i64().unwrap();

    let mut tool_page = vec![second_tool.clone()];
    tool_page.extend((108..=206).map(|cursor| tool_event(cursor, &session)));
    let last_tool =
        json!({"name":"write","state":"failed","startedAtMs":2_001,"finishedAtMs":2_002});
    tool_page.last_mut().unwrap()["tool"] = last_tool.clone();
    call(
        &restarted,
        "POST",
        &sync,
        GRANT,
        submit(&instances[0], 106, &tool_page),
        StatusCode::NO_CONTENT,
    )
    .await;

    let journal_path = format!("{session_path}?tool_after=0");
    let journal = call(
        &restarted,
        "GET",
        &journal_path,
        DEVICE,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(journal["attempt"]["state"], "running");
    assert_eq!(
        journal["attempt"]["toolSpans"].as_array().unwrap().len(),
        16
    );
    let journal_events = journal["toolEvents"].as_array().unwrap();
    assert_eq!(journal_events.len(), 100);
    assert!(
        journal_events
            .windows(2)
            .all(|pair| pair[0]["cursor"].as_i64().unwrap() < pair[1]["cursor"].as_i64().unwrap())
    );
    let mut first_tool = tool.clone();
    first_tool["cursor"] = journal_events[0]["cursor"].clone();
    assert_eq!(journal_events[0], first_tool);
    assert_eq!(journal["nextToolCursor"], journal_events[99]["cursor"]);
    call(
        &restarted,
        "GET",
        &journal_path,
        OTHER,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &restarted,
        "GET",
        &format!("{session_path}?tool_after=-1"),
        ADMIN,
        Value::Null,
        StatusCode::BAD_REQUEST,
    )
    .await;
    let foreign_path = format!(
        "/v1/tasks/{}/sessions/{foreign_session}?tool_after=0",
        tasks[1]["id"].as_str().unwrap()
    );
    call(
        &restarted,
        "GET",
        &foreign_path,
        DEVICE,
        Value::Null,
        StatusCode::NOT_FOUND,
    )
    .await;
    let missing = call(
        &restarted,
        "GET",
        &format!("/v1/tasks/{id}/sessions/{foreign_session}?tool_after=0"),
        DEVICE,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        missing,
        json!({
            "project":"attempts-project","issueId":"attempt-history","attempt":null,
            "toolEvents":[],"nextToolCursor":null
        })
    );

    let mut interrupted = running.clone();
    interrupted["cursor"] = json!(207);
    interrupted["attempt"]["state"] = json!("interrupted");
    interrupted["attempt"]["finishedAtMs"] = json!(2_003);
    call(
        &restarted,
        "POST",
        &sync,
        GRANT,
        submit(&instances[0], 206, &[interrupted]),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &restarted,
        "POST",
        &sync,
        GRANT,
        submit(&instances[0], 207, &[tool_event(208, &session)]),
        StatusCode::BAD_REQUEST,
    )
    .await;
    let raw_path = format!("{path}?after={after_attempt}");
    let raw = call(&restarted, "GET", &raw_path, ADMIN, Value::Null, StatusCode::OK).await;
    let tool_events = raw["events"].as_array().unwrap();
    assert_eq!(tool_events.len(), 100);
    assert!(tool_events.iter().all(|event| event["kind"] == "implementation_tool"));
    let progress_path = format!("{raw_path}&progress_only=true");
    let progress = call(&restarted, "GET", &progress_path, ADMIN, Value::Null, StatusCode::OK).await;
    let milestones = progress["events"].as_array().unwrap();
    assert_eq!(milestones.len(), 1);
    assert!(milestones[0]["cursor"].as_i64().unwrap() > tool_events.last().unwrap()["cursor"].as_i64().unwrap());
    assert_eq!(milestones[0]["kind"], "implementation_attempt");
    assert_eq!(milestones[0]["attempt"]["state"], "interrupted");

    drop(restarted);
    let restarted = open().await;
    let current = call(
        &restarted,
        "GET",
        &session_path,
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(current["attempt"]["state"], "interrupted");
    assert_eq!(
        current["attempt"]["toolSpans"].as_array().unwrap()[..2],
        [tool.clone(), second_tool["tool"].clone()],
    );
    let page = call(
        &restarted,
        "GET",
        &format!("{session_path}?tool_after={}", journal["nextToolCursor"]),
        DEVICE,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(page["attempt"]["state"], "interrupted");
    assert!(page["nextToolCursor"].is_null());
    let mut last_tool = last_tool;
    last_tool["cursor"] = page["toolEvents"][0]["cursor"].clone();
    assert_eq!(page["toolEvents"], json!([last_tool]));
    let empty = call(
        &restarted,
        "GET",
        &format!("{session_path}?tool_after={}", last_tool["cursor"]),
        DEVICE,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(empty["toolEvents"], json!([]));
    assert!(empty["nextToolCursor"].is_null());

    let cancelled_session = format!("{local}-tests-{}", "e".repeat(32));
    let mut started = running;
    started["cursor"] = json!(208);
    started["attempt"]["sessionId"] = json!(cancelled_session);
    started["attempt"]["retryOf"] = json!(session);
    let observed = tool_event(209, &cancelled_session);
    call(
        &restarted,
        "POST",
        &sync,
        GRANT,
        submit(&instances[0], 207, &[started.clone(), observed]),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &restarted,
        "POST",
        &format!("/v1/tasks/{id}/cancel"),
        ADMIN,
        json!({}),
        StatusCode::ACCEPTED,
    )
    .await;
    started["cursor"] = json!(210);
    started["attempt"]["state"] = json!("cancelled");
    started["attempt"]["finishedAtMs"] = json!(2_003);
    call(
        &restarted,
        "POST",
        &sync,
        GRANT,
        json!({
            "executorId":"attempts","localInstance":instances[0],"after":209,
            "events":[started,{"cursor":211,"phase":"cancelled","state":"cancelled"}],
            "observation":{"phase":"cancelled","state":"cancelled"},
        }),
        StatusCode::NO_CONTENT,
    )
    .await;
    let cancelled = call(
        &restarted,
        "GET",
        &format!("/v1/tasks/{id}/sessions/{cancelled_session}?tool_after=0"),
        DEVICE,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(cancelled["attempt"]["state"], "cancelled");
    assert_eq!(cancelled["toolEvents"].as_array().unwrap().len(), 1);
    assert_eq!(cancelled["toolEvents"][0]["name"], "read");
    assert!(cancelled["nextToolCursor"].is_null());
    std::fs::remove_dir_all(assets).unwrap();
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn device_claims_match_required_capabilities_within_the_job_profile() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let open = || async {
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .router()
    };
    let app = open().await;
    let project = "profile-capabilities";
    call(
        &app,
        "PUT",
        &format!("/v1/projects/{project}"),
        ADMIN,
        json!({"name":"Profile capabilities"}),
        StatusCode::CREATED,
    )
    .await;
    for (device, enrollment, credential, profiles) in [
        ("full-capabilities", GRANT, DEVICE, json!(["tests", "lint"])),
        ("limited-capabilities", OTHER, REPLACEMENT, json!(["tests"])),
    ] {
        call(
            &app,
            "PUT",
            &format!("/v1/admin/devices/{device}"),
            ADMIN,
            json!({"enrollment_token":enrollment,"projects":[project],"profiles":profiles,"capacity":1}),
            StatusCode::CREATED,
        )
        .await;
        call(
            &app,
            "POST",
            &format!("/v1/devices/{device}/enroll"),
            enrollment,
            json!({"credential":credential}),
            StatusCode::NO_CONTENT,
        )
        .await;
    }

    let required = json!(["sandbox.bubblewrap", "platform.linux"]);
    let job = json!({
        "id":"capability-target","project":project,"profile":"tests","input":{},"max_attempts":1,
        "required_capabilities":required,
    });
    call(
        &app,
        "POST",
        "/v1/jobs",
        ADMIN,
        job.clone(),
        StatusCode::CREATED,
    )
    .await;
    let mut replay = job.clone();
    replay["required_capabilities"] = json!(["platform.linux", "sandbox.bubblewrap"]);
    call(&app, "POST", "/v1/jobs", ADMIN, replay, StatusCode::OK).await;
    let mut changed = job.clone();
    changed["required_capabilities"] = json!(["platform.linux"]);
    call(
        &app,
        "POST",
        "/v1/jobs",
        ADMIN,
        changed,
        StatusCode::CONFLICT,
    )
    .await;
    for invalid in [
        json!(["sandbox.bubblewrap", "sandbox.bubblewrap"]),
        json!(["Sandbox.Bubblewrap"]),
    ] {
        let mut job = job.clone();
        job["id"] = json!("capability-invalid");
        job["required_capabilities"] = invalid;
        call(
            &app,
            "POST",
            "/v1/jobs",
            ADMIN,
            job,
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    call(
        &app,
        "POST",
        "/v1/jobs",
        ADMIN,
        json!({"id":"capability-portable","project":project,"profile":"tests","input":{},"max_attempts":1}),
        StatusCode::CREATED,
    )
    .await;

    let claim = "/v1/devices/full-capabilities/claim";
    let old = call(
        &app,
        "POST",
        claim,
        DEVICE,
        json!({"worker":"legacy","profiles":["tests"],"capacity":1}),
        StatusCode::OK,
    )
    .await;
    assert_eq!(old["job"]["id"], "capability-portable");
    call(
        &app,
        "POST",
        "/v1/devices/full-capabilities/complete",
        DEVICE,
        json!({"key":old["key"],"result":{"state":"succeeded","output":{}}}),
        StatusCode::NO_CONTENT,
    )
    .await;

    let mut partial = json!({
        "worker":"multi-profile","profiles":["tests","lint"],"capacity":1,
        "profile_capabilities":{"tests":["sandbox.bubblewrap"],"lint":required},
    });
    call(
        &app,
        "POST",
        claim,
        DEVICE,
        partial.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    for invalid in [
        json!({"tests":["sandbox.bubblewrap", "sandbox.bubblewrap"]}),
        json!({"tests":["sandbox..bubblewrap"]}),
        json!({"lint":["sandbox.bubblewrap"]}),
    ] {
        call(
            &app,
            "POST",
            claim,
            DEVICE,
            json!({"worker":"invalid","profiles":["tests"],"capacity":1,"profile_capabilities":invalid}),
            StatusCode::BAD_REQUEST,
        )
        .await;
    }

    let limited_claim = "/v1/devices/limited-capabilities/claim";
    call(
        &app,
        "POST",
        limited_claim,
        REPLACEMENT,
        json!({
            "worker":"limited-worker","profiles":["tests","lint"],"capacity":1,
            "profile_capabilities":{"tests":["platform.linux"],"lint":required},
        }),
        StatusCode::NO_CONTENT,
    )
    .await;
    drop(app);
    let app = open().await;
    let inventory = "/v1/admin/devices/limited-capabilities/workers";
    call(
        &app,
        "GET",
        inventory,
        REPLACEMENT,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let limited = call(&app, "GET", inventory, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(limited["enrolled"], true);
    assert_eq!(limited["capacity"], 1);
    let worker = &limited["workers"][0];
    assert_eq!(worker["worker"], "limited-worker");
    assert_eq!(
        worker["profile_capabilities"],
        json!({"tests":["platform.linux"]})
    );
    assert!(
        worker["last_seen_at_ms"]
            .as_i64()
            .is_some_and(|seen| seen > 0)
    );

    let inventory = "/v1/admin/devices/full-capabilities/workers";
    let before = call(&app, "GET", inventory, ADMIN, Value::Null, StatusCode::OK).await;
    let before = before["workers"].as_array().unwrap();
    assert_eq!(before.len(), 2);
    let legacy = before
        .iter()
        .find(|worker| worker["worker"] == "legacy")
        .unwrap();
    assert_eq!(legacy["profile_capabilities"], json!({"tests":[]}));
    let observed = before
        .iter()
        .find(|worker| worker["worker"] == "multi-profile")
        .unwrap();
    assert_eq!(
        observed["profile_capabilities"]["tests"],
        json!(["sandbox.bubblewrap"])
    );
    assert_eq!(
        observed["profile_capabilities"]["lint"],
        json!(["platform.linux", "sandbox.bubblewrap"])
    );

    partial["profile_capabilities"]["tests"] = required;
    let matched = call(&app, "POST", claim, DEVICE, partial, StatusCode::OK).await;
    assert_eq!(matched["job"]["id"], "capability-target");
    assert_eq!(
        matched["job"]["required_capabilities"],
        json!(["platform.linux", "sandbox.bubblewrap"])
    );
    let after = call(&app, "GET", inventory, ADMIN, Value::Null, StatusCode::OK).await;
    let after = after["workers"].as_array().unwrap();
    assert_eq!(after.len(), before.len());
    let updated = after
        .iter()
        .find(|worker| worker["worker"] == "multi-profile")
        .unwrap();
    assert_eq!(
        updated["profile_capabilities"]["tests"],
        matched["job"]["required_capabilities"]
    );
    assert!(
        updated["last_seen_at_ms"].as_i64().unwrap()
            >= observed["last_seen_at_ms"].as_i64().unwrap()
    );

    let db = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query(
        "INSERT INTO pika_device_workers (device,worker,profile_capabilities,last_seen_at)
         SELECT 'limited-capabilities','prior-' || slot,'{}','2000-01-01'
         FROM generate_series(1,256) AS slot",
    )
    .execute(&db)
    .await
    .unwrap();
    call(
        &app,
        "POST",
        limited_claim,
        REPLACEMENT,
        json!({"worker":"latest-worker","profiles":["tests"],"capacity":1}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let limited = call(
        &app,
        "GET",
        "/v1/admin/devices/limited-capabilities/workers",
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    let recent = limited["workers"].as_array().unwrap();
    assert_eq!(recent.len(), 256);
    assert!(
        recent
            .iter()
            .any(|worker| worker["worker"] == "latest-worker")
    );
}

mod review_session_helpers {
    use super::{Router, StatusCode, Value, call, json};
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sha2::{Digest, Sha256};

    const TIMESTAMP: &str = "2026-12-01T00:00:00.000Z";

    pub(super) struct SessionDevice {
        pub(super) id: &'static str,
        pub(super) token: &'static str,
    }

    impl SessionDevice {
        pub(super) async fn request(
            &self,
            app: &Router,
            method: &str,
            action: &str,
            body: Value,
            status: StatusCode,
        ) -> Value {
            call(
                app,
                method,
                &format!("/v1/devices/{}/{action}", self.id),
                self.token,
                body,
                status,
            )
            .await
        }
    }

    pub(super) fn checkpoint(session: &str, messages: &[&str]) -> Value {
        checkpoint_at(session, "/work", messages)
    }

    pub(super) fn checkpoint_at(session: &str, cwd: &str, messages: &[&str]) -> Value {
        let mut entries = vec![json!({"type":"session","version":3,"id":session,
            "timestamp":TIMESTAMP,"cwd":cwd})];
        let mut parent = Value::Null;
        for (index, content) in messages.iter().enumerate() {
            let id = format!("{:08x}", index + 1);
            entries.push(
                json!({"type":"message","id":id,"parentId":parent,"timestamp":TIMESTAMP,
                "message":{"role":"user","content":content,"timestamp":0}}),
            );
            parent = json!(id);
        }
        let bytes = serde_json::to_vec(&json!({"version":1,"entries":entries})).unwrap();
        json!({"sessionId":session,"bodyBase64":STANDARD.encode(&bytes),
            "sha256":hex::encode(Sha256::digest(&bytes))})
    }

    pub(super) fn save(key: &Value, mut snapshot: Value) -> Value {
        snapshot["key"] = key.clone();
        snapshot
    }

    pub(super) fn artifact_input(assignment: &Value) -> Value {
        let artifact = &assignment["job"]["input"]["artifact"];
        serde_json::from_slice(
            &STANDARD
                .decode(artifact["content_base64"].as_str().unwrap())
                .unwrap(),
        )
        .unwrap()
    }

    pub(super) fn completion(assignment: &Value, session: &str, mut data: Value) -> Value {
        let artifact = &assignment["job"]["input"]["artifact"];
        let input = artifact_input(assignment);
        data["revision"] = input["revision"].clone();
        data["artifactSha256"] = artifact["sha256"].clone();
        data["sessionId"] = json!(session);
        data["span"] = json!({"spanId":"5555555555555555","traceId":input["traceId"]});
        json!({"key":assignment["key"],"result":{"state":"succeeded","output":data}})
    }
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn review_sessions_resume_approved_lead_across_devices_without_public_transcript() {
    use review_session_helpers::{SessionDevice, checkpoint, checkpoint_at, completion, save};

    const INITIAL: SessionDevice = SessionDevice {
        id: "review-session-original",
        token: DEVICE,
    };
    const NEXT: SessionDevice = SessionDevice {
        id: "review-session-replacement",
        token: REPLACEMENT,
    };
    const REVISION: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const LEAD_SESSION: &str = "10000000-0000-4000-8000-000000000001";
    const ABANDONED_SESSION: &str = "10000000-0000-4000-8000-000000000002";
    const FIRST_MARKER: &str = "private transcript from the approved plan";
    const NEXT_MARKER: &str = "private transcript from the resumed plan";

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_review_swarm(
            r#"
[workflows.session-review]
coordinator = "orchestrator"
workers = [{ slot = "behavior", agent = "correctness" }]
concurrency = 1
aggregation = "review-findings"
resumeSession = true
"#,
        )
        .unwrap();
    let app = service.router();
    let database = sqlx::PgPool::connect(&url).await.unwrap();
    call(
        &app,
        "PUT",
        "/v1/projects/session-project",
        ADMIN,
        json!({"name":"Review session project"}),
        StatusCode::CREATED,
    )
    .await;
    for (device, grant) in [(INITIAL, GRANT), (NEXT, OTHER)] {
        call(
            &app,
            "PUT",
            &format!("/v1/admin/devices/{}", device.id),
            ADMIN,
            json!({"enrollment_token":grant,"projects":["session-project"],
                "profiles":["orchestrator","correctness"],"capacity":1}),
            StatusCode::CREATED,
        )
        .await;
        call(
            &app,
            "POST",
            &format!("/v1/devices/{}/enroll", device.id),
            grant,
            json!({"credential":device.token}),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    call(&app, "POST", "/v1/tasks", ADMIN,
        json!({"requestId":"session-resume","project":"session-project","outcome":"Review safely.",
          "criteria":["Check the proposed change."],"review":{"revision":REVISION,"workflow":"session-review",
          "patch":"diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n"}}),
        StatusCode::ACCEPTED).await;
    service.advance_reviews().await.unwrap();
    let without_capability = json!({"worker":"lead","profiles":["orchestrator"],"capacity":1});
    let lead = json!({"worker":"lead","profiles":["orchestrator"],"capacity":1,
        "profile_capabilities":{"orchestrator":["review.session"]}});
    INITIAL
        .request(
            &app,
            "POST",
            "claim",
            without_capability,
            StatusCode::NO_CONTENT,
        )
        .await;
    let abandoned = INITIAL
        .request(&app, "POST", "claim", lead.clone(), StatusCode::OK)
        .await;
    assert_eq!(
        abandoned["job"]["required_capabilities"],
        json!(["review.session"])
    );
    let abandoned_key = &abandoned["key"];
    INITIAL
        .request(
            &app,
            "POST",
            "review-sessions",
            json!({"key":abandoned_key}),
            StatusCode::NO_CONTENT,
        )
        .await;
    let abandoned_snapshot = checkpoint(ABANDONED_SESSION, &["discarded expired transcript"]);
    INITIAL
        .request(
            &app,
            "PUT",
            "review-sessions",
            save(abandoned_key, abandoned_snapshot.clone()),
            StatusCode::NO_CONTENT,
        )
        .await;
    sqlx::query("UPDATE pika_queue_attempts SET expires_at=clock_timestamp() WHERE job_id=$1 AND generation=$2")
        .bind(abandoned_key["job"].as_str().unwrap())
        .bind(abandoned_key["generation"].as_i64().unwrap() as i32)
        .execute(&database).await.unwrap();
    assert_eq!(service.reap_expired().await.unwrap(), 1);
    INITIAL
        .request(
            &app,
            "PUT",
            "review-sessions",
            save(abandoned_key, abandoned_snapshot),
            StatusCode::CONFLICT,
        )
        .await;

    let initial = INITIAL
        .request(&app, "POST", "claim", lead.clone(), StatusCode::OK)
        .await;
    let initial_key = &initial["key"];
    assert_eq!(initial_key["job"], abandoned_key["job"]);
    assert_eq!(initial_key["generation"], 2);
    INITIAL
        .request(
            &app,
            "POST",
            "review-sessions",
            json!({"key":initial_key}),
            StatusCode::NO_CONTENT,
        )
        .await;
    call(
        &app,
        "POST",
        &format!("/v1/devices/{}/review-sessions", INITIAL.id),
        REPLACEMENT,
        json!({"key":initial_key}),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let first = checkpoint(LEAD_SESSION, &[FIRST_MARKER]);
    let mut invalid_digest = first.clone();
    invalid_digest["sha256"] = json!("0".repeat(64));
    INITIAL
        .request(
            &app,
            "PUT",
            "review-sessions",
            save(initial_key, invalid_digest),
            StatusCode::BAD_REQUEST,
        )
        .await;
    for _ in 0..2 {
        INITIAL
            .request(
                &app,
                "PUT",
                "review-sessions",
                save(initial_key, first.clone()),
                StatusCode::NO_CONTENT,
            )
            .await;
    }
    INITIAL
        .request(
            &app,
            "PUT",
            "review-sessions",
            save(
                initial_key,
                checkpoint(LEAD_SESSION, &["altered transcript"]),
            ),
            StatusCode::CONFLICT,
        )
        .await;
    INITIAL.request(&app, "POST", "complete",
        completion(&initial, LEAD_SESSION, json!({"actions":[{"type":"ask",
          "question":"Which behavior should be checked?","reason":"The supported clients differ."}]})),
        StatusCode::NO_CONTENT).await;
    service.advance_reviews().await.unwrap();
    let review = "/v1/tasks/task-session-resume";
    let waiting = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(waiting["phase"], "waiting");
    let age_checkpoint = || {
        sqlx::query(
            "UPDATE pika_review_workflows SET checked_at=clock_timestamp()-interval '2 days'
             WHERE id='task-session-resume'",
        )
        .execute(&database)
    };
    age_checkpoint().await.unwrap();
    service.prune_review_sessions().await.unwrap();
    drop(app);
    drop(service);

    let restarted = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = restarted.router();
    call(
        &app,
        "POST",
        &format!("{review}/answer"),
        ADMIN,
        json!({"questionId":waiting["question"]["id"],"answer":"Check the new client."}),
        StatusCode::ACCEPTED,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let resumed = NEXT
        .request(&app, "POST", "claim", lead.clone(), StatusCode::OK)
        .await;
    let resumed_key = &resumed["key"];
    assert_eq!(resumed_key["device"], NEXT.id);
    assert!(resumed_key["job"].as_str().unwrap().ends_with("plan.r1"));
    assert_eq!(
        NEXT.request(
            &app,
            "POST",
            "review-sessions",
            json!({"key":resumed_key}),
            StatusCode::OK
        )
        .await,
        first
    );
    INITIAL
        .request(
            &app,
            "POST",
            "review-sessions",
            json!({"key":resumed_key}),
            StatusCode::UNAUTHORIZED,
        )
        .await;
    NEXT.request(
        &app,
        "PUT",
        "review-sessions",
        save(
            resumed_key,
            checkpoint(ABANDONED_SESSION, &[FIRST_MARKER, NEXT_MARKER]),
        ),
        StatusCode::CONFLICT,
    )
    .await;
    NEXT.request(
        &app,
        "PUT",
        "review-sessions",
        save(
            resumed_key,
            checkpoint(LEAD_SESSION, &["changed prior turn", NEXT_MARKER]),
        ),
        StatusCode::CONFLICT,
    )
    .await;
    let next = checkpoint_at(
        LEAD_SESSION,
        "/new-device-work",
        &[FIRST_MARKER, NEXT_MARKER],
    );
    NEXT.request(
        &app,
        "PUT",
        "review-sessions",
        save(resumed_key, next.clone()),
        StatusCode::NO_CONTENT,
    )
    .await;
    NEXT.request(
        &app,
        "POST",
        "complete",
        completion(
            &resumed,
            LEAD_SESSION,
            json!({"actions":[{"type":"swarm","workflow":"session-review",
          "workers":[review_brief("behavior","Review the proposed behavior.")]}]}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let worker = NEXT
        .request(
            &app,
            "POST",
            "claim",
            json!({"worker":"worker","profiles":["correctness"],"capacity":1}),
            StatusCode::OK,
        )
        .await;
    assert!(
        worker["job"]["required_capabilities"].is_null()
            || worker["job"]["required_capabilities"] == json!([])
    );
    NEXT.request(
        &app,
        "POST",
        "review-sessions",
        json!({"key":worker["key"]}),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    NEXT.request(
        &app,
        "POST",
        "complete",
        completion(
            &worker,
            "independent-worker-session",
            json!({"report":{"profile":"correctness","evidence":[],"findings":[]}}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    restarted.advance_reviews().await.unwrap();
    let synthesis = INITIAL
        .request(&app, "POST", "claim", lead, StatusCode::OK)
        .await;
    let synthesis_key = &synthesis["key"];
    assert!(
        synthesis_key["job"]
            .as_str()
            .unwrap()
            .ends_with("synthesis")
    );
    assert_eq!(
        INITIAL
            .request(
                &app,
                "POST",
                "review-sessions",
                json!({"key":synthesis_key}),
                StatusCode::OK
            )
            .await,
        next
    );
    INITIAL
        .request(
            &app,
            "PUT",
            "review-sessions",
            save(
                synthesis_key,
                checkpoint(
                    LEAD_SESSION,
                    &[FIRST_MARKER, NEXT_MARKER, "private synthesis turn"],
                ),
            ),
            StatusCode::NO_CONTENT,
        )
        .await;
    INITIAL
        .request(
            &app,
            "POST",
            "complete",
            completion(
                &synthesis,
                LEAD_SESSION,
                json!({"actions":[{"type":"finalize","findings":[]}]}),
            ),
            StatusCode::NO_CONTENT,
        )
        .await;
    restarted.advance_reviews().await.unwrap();
    let final_review = call(&app, "GET", review, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(final_review["phase"], "completed");
    let job_id = synthesis_key["job"].as_str().unwrap();
    for path in [
        review.to_owned(),
        format!("{review}/events"),
        format!("/v1/jobs/{job_id}"),
        format!("/v1/jobs/{job_id}/events"),
    ] {
        let public = call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK)
            .await
            .to_string();
        for marker in [
            FIRST_MARKER,
            NEXT_MARKER,
            "private synthesis turn",
            first["bodyBase64"].as_str().unwrap(),
            next["bodyBase64"].as_str().unwrap(),
        ] {
            assert!(
                !public.contains(marker),
                "{path} exposed a private checkpoint"
            );
        }
    }
    age_checkpoint().await.unwrap();
    restarted.prune_review_sessions().await.unwrap();
    let retained: i64 = sqlx::query_scalar("SELECT count(*) FROM pika_review_sessions")
        .fetch_one(&database)
        .await
        .unwrap();
    assert_eq!(retained, 0);
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn review_waits_resume_same_session_after_buffered_child_and_idle_deadline() {
    use review_session_helpers::{SessionDevice, artifact_input, checkpoint, completion, save};

    const INITIAL: SessionDevice = SessionDevice {
        id: "wait-device-initial",
        token: DEVICE,
    };
    const NEXT: SessionDevice = SessionDevice {
        id: "wait-device-next",
        token: REPLACEMENT,
    };
    const SESSION: &str = "20000000-0000-4000-8000-000000000001";
    const HISTORY: [&str; 5] = [
        "Plan the review",
        "Read the behavior result",
        "Read the regression result",
        "Handle the deadline",
        "Synthesize the findings",
    ];
    const PROJECT: &str = "wait-project";
    const WORKFLOW: &str = "task-durable-wait";

    const SWARM: &str = r#"
[workflows.wait-review]
coordinator = "orchestrator"
workers = [{ slot = "behavior", agent = "correctness" }, { slot = "regression", agent = "tests" }]
concurrency = 2
aggregation = "review-findings"
resumeSession = true
durableWaits = true
"#;

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .with_review_swarm(SWARM)
        .unwrap();
    let app = service.router();
    let database = sqlx::PgPool::connect(&url).await.unwrap();
    call(
        &app,
        "PUT",
        &format!("/v1/projects/{PROJECT}"),
        ADMIN,
        json!({"name":"Durable review waits"}),
        StatusCode::CREATED,
    )
    .await;
    for (device, grant) in [(INITIAL, GRANT), (NEXT, OTHER)] {
        call(
            &app,
            "PUT",
            &format!("/v1/admin/devices/{}", device.id),
            ADMIN,
            json!({"enrollment_token":grant,"projects":[PROJECT],
                "profiles":["orchestrator","correctness","tests"],"capacity":3}),
            StatusCode::CREATED,
        )
        .await;
        call(
            &app,
            "POST",
            &format!("/v1/devices/{}/enroll", device.id),
            grant,
            json!({"credential":device.token}),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    let submit = async |app: &Router, request_id: &str| {
        call(app, "POST", "/v1/tasks", ADMIN,
            json!({"requestId":request_id,"project":PROJECT,"outcome":"Review the change.",
                "criteria":["Check the proposed change."],"review":{"workflow":"wait-review",
                "revision":"a".repeat(40),
                "patch":"diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n"}}),
            StatusCode::ACCEPTED).await
    };
    assert_eq!(submit(&app, "durable-wait").await["id"], WORKFLOW);
    let lead = json!({"worker":"lead","profiles":["orchestrator"],"capacity":1,
        "profile_capabilities":{"orchestrator":["review.session","review.wait"]}});
    let claim_lead = async |app: &Router, device: SessionDevice, status| {
        device
            .request(app, "POST", "claim", lead.clone(), status)
            .await
    };
    let load = async |app: &Router, device: &SessionDevice, assignment: &Value, status| {
        device
            .request(
                app,
                "POST",
                "review-sessions",
                json!({"key":assignment["key"]}),
                status,
            )
            .await
    };
    let finish_lead =
        async |app: &Router, device: &SessionDevice, assignment: &Value, turns: usize, action| {
            device
                .request(
                    app,
                    "PUT",
                    "review-sessions",
                    save(&assignment["key"], checkpoint(SESSION, &HISTORY[..turns])),
                    StatusCode::NO_CONTENT,
                )
                .await;
            device
                .request(
                    app,
                    "POST",
                    "complete",
                    completion(assignment, SESSION, json!({"actions":[action]})),
                    StatusCode::NO_CONTENT,
                )
                .await;
        };
    let claim_worker = async |app: &Router, profile: &str| {
        INITIAL
            .request(
                app,
                "POST",
                "claim",
                json!({"worker":profile,"profiles":[profile],"capacity":3}),
                StatusCode::OK,
            )
            .await
    };
    let finish_worker = async |app: &Router, assignment: &Value, profile| {
        INITIAL
            .request(
                app,
                "POST",
                "complete",
                completion(
                    assignment,
                    profile,
                    json!({"report":{"profile":profile,"evidence":[],"findings":[]}}),
                ),
                StatusCode::NO_CONTENT,
            )
            .await;
    };

    service.advance_reviews().await.unwrap();
    INITIAL
        .request(
            &app,
            "POST",
            "claim",
            json!({"worker":"lead","profiles":["orchestrator"],"capacity":1,
        "profile_capabilities":{"orchestrator":["review.session"]}}),
            StatusCode::NO_CONTENT,
        )
        .await;
    let plan = claim_lead(&app, INITIAL, StatusCode::OK).await;
    assert_eq!(
        plan["job"]["required_capabilities"],
        json!(["review.session", "review.wait"])
    );
    let plan_input = artifact_input(&plan);
    let initial_cursor = plan_input["waitCursor"].as_u64().unwrap();
    assert_eq!(
        load(&app, &INITIAL, &plan, StatusCode::NO_CONTENT).await,
        Value::Null
    );
    let wait_for_behavior = |cursor| {
        json!({"type":"swarm","workflow":"wait-review","workers":[
        review_brief("behavior","Review behavior."), review_brief("regression","Review regression coverage.")
    ],"wait":{"afterCursor":cursor,"slot":"behavior"}})
    };
    finish_lead(&app, &INITIAL, &plan, 1, wait_for_behavior(initial_cursor)).await;
    service.advance_reviews().await.unwrap();
    let waiting = call(
        &app,
        "GET",
        &format!("/v1/tasks/{WORKFLOW}"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        waiting["waitingOn"],
        json!({"stage":"wake.r1","slot":"behavior","deadlineMs":null})
    );
    claim_lead(&app, NEXT, StatusCode::NO_CONTENT).await;

    let behavior = claim_worker(&app, "correctness").await;
    let regression = claim_worker(&app, "tests").await;
    finish_worker(&app, &behavior, "correctness").await;
    service.advance_reviews().await.unwrap();
    let first = claim_lead(&app, NEXT, StatusCode::OK).await;
    assert!(first["key"]["job"].as_str().unwrap().ends_with("wake.r1"));
    let first_input = artifact_input(&first);
    assert_eq!(first_input["phase"], "wake");
    assert_eq!(first_input["event"]["kind"], "child_result");
    assert_eq!(first_input["event"]["slot"], "behavior");
    assert_eq!(first_input["event"]["state"], "succeeded");
    assert_eq!(first_input["event"]["report"]["profile"], "correctness");
    let first_cursor = first_input["event"]["cursor"].as_u64().unwrap();
    assert_eq!(
        first_input["completed"],
        json!([{"slot":"behavior","state":"succeeded","cursor":first_cursor}])
    );
    assert_eq!(first_input["waitCursor"], first_cursor);
    assert!(first_cursor > initial_cursor);
    assert_eq!(
        load(&app, &NEXT, &first, StatusCode::OK).await,
        checkpoint(SESSION, &HISTORY[..1])
    );

    finish_worker(&app, &regression, "tests").await;
    service.advance_reviews().await.unwrap();
    let buffered_cursor: i64 = sqlx::query_scalar(
        "SELECT cursor FROM pika_review_wake_events WHERE workflow_id=$1 AND source='child:regression'",
    )
    .bind(WORKFLOW)
    .fetch_one(&database)
    .await
    .unwrap();
    claim_lead(&app, INITIAL, StatusCode::NO_CONTENT).await;
    finish_lead(
        &app,
        &NEXT,
        &first,
        2,
        json!({"type":"wait","afterCursor":first_cursor,"slot":"regression"}),
    )
    .await;
    service.advance_reviews().await.unwrap();
    drop(app);
    drop(service);

    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    tokio::try_join!(service.advance_reviews(), service.advance_reviews()).unwrap();
    let second = claim_lead(&app, INITIAL, StatusCode::OK).await;
    assert!(second["key"]["job"].as_str().unwrap().ends_with("wake.r2"));
    let second_input = artifact_input(&second);
    assert_eq!(second_input["phase"], "wake");
    assert_eq!(second_input["event"]["kind"], "child_result");
    assert_eq!(second_input["event"]["slot"], "regression");
    assert_eq!(second_input["event"]["state"], "succeeded");
    assert_eq!(second_input["event"]["report"]["profile"], "tests");
    assert_eq!(
        second_input["completed"],
        json!([
            {"slot":"behavior","state":"succeeded","cursor":first_cursor},
            {"slot":"regression","state":"succeeded","cursor":buffered_cursor},
        ])
    );
    let second_cursor = second_input["event"]["cursor"].as_u64().unwrap();
    assert_eq!(second_input["event"]["cursor"], buffered_cursor);
    assert_eq!(second_input["waitCursor"], second_cursor);
    assert!(second_cursor > first_cursor);
    assert_eq!(
        load(&app, &INITIAL, &second, StatusCode::OK).await,
        checkpoint(SESSION, &HISTORY[..2])
    );
    finish_lead(
        &app,
        &INITIAL,
        &second,
        3,
        json!({"type":"wait","afterCursor":second_cursor,"timeoutMs":86400000}),
    )
    .await;
    service.advance_reviews().await.unwrap();
    claim_lead(&app, NEXT, StatusCode::NO_CONTENT).await;

    let due = sqlx::query("UPDATE pika_review_waits SET due_at=clock_timestamp() WHERE workflow_id=$1 AND due_at IS NOT NULL")
        .bind(WORKFLOW).execute(&database).await.unwrap();
    assert_eq!(due.rows_affected(), 1);
    service.advance_reviews().await.unwrap();
    let deadline = claim_lead(&app, NEXT, StatusCode::OK).await;
    assert!(
        deadline["key"]["job"]
            .as_str()
            .unwrap()
            .ends_with("wake.r3")
    );
    let deadline_input = artifact_input(&deadline);
    assert_eq!(deadline_input["phase"], "wake");
    assert_eq!(deadline_input["event"]["kind"], "deadline");
    assert!(deadline_input["event"]["slot"].is_null());
    assert!(deadline_input["event"]["cursor"].as_u64().unwrap() > second_cursor);
    assert_eq!(
        deadline_input["waitCursor"],
        deadline_input["event"]["cursor"]
    );
    assert_eq!(
        load(&app, &NEXT, &deadline, StatusCode::OK).await,
        checkpoint(SESSION, &HISTORY[..3])
    );
    finish_lead(&app, &NEXT, &deadline, 4, json!({"type":"continue"})).await;
    service.advance_reviews().await.unwrap();

    let synthesis = claim_lead(&app, INITIAL, StatusCode::OK).await;
    assert!(
        synthesis["key"]["job"]
            .as_str()
            .unwrap()
            .ends_with("synthesis")
    );
    assert_eq!(
        load(&app, &INITIAL, &synthesis, StatusCode::OK).await,
        checkpoint(SESSION, &HISTORY[..4])
    );
    finish_lead(
        &app,
        &INITIAL,
        &synthesis,
        5,
        json!({"type":"finalize","findings":[]}),
    )
    .await;
    service.advance_reviews().await.unwrap();
    claim_lead(&app, NEXT, StatusCode::NO_CONTENT).await;
    let task = call(
        &app,
        "GET",
        &format!("/v1/tasks/{WORKFLOW}"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(task["phase"], "completed");

    for assignment in [&first, &second, &deadline] {
        let queued: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pika_queue_events WHERE job_id=$1 AND kind='queued'",
        )
        .bind(assignment["key"]["job"].as_str().unwrap())
        .fetch_one(&database)
        .await
        .unwrap();
        assert_eq!(queued, 1);
    }

    let app = service.clone().with_review_swarm(SWARM).unwrap().router();
    let task = submit(&app, "cancel-durable-wake").await;
    let path = format!("/v1/tasks/{}", task["id"].as_str().unwrap());
    service.advance_reviews().await.unwrap();
    let plan = claim_lead(&app, INITIAL, StatusCode::OK).await;
    let cursor = artifact_input(&plan)["waitCursor"].as_u64().unwrap();
    let mut condition = wait_for_behavior(cursor);
    condition["wait"]["timeoutMs"] = json!(86_400_000);
    finish_lead(&app, &INITIAL, &plan, 1, condition).await;
    service.advance_reviews().await.unwrap();
    let behavior = claim_worker(&app, "correctness").await;
    let expired = sqlx::query(
        "UPDATE pika_review_waits SET due_at=clock_timestamp()-interval '1 second' WHERE workflow_id=$1",
    )
    .bind(task["id"].as_str().unwrap())
    .execute(&database)
    .await
    .unwrap();
    assert_eq!(expired.rows_affected(), 1);
    finish_worker(&app, &behavior, "correctness").await;
    service.advance_reviews().await.unwrap();
    let wake = claim_lead(&app, NEXT, StatusCode::OK).await;
    assert!(wake["key"]["job"].as_str().unwrap().ends_with("wake.r1"));
    let wake_input = artifact_input(&wake);
    assert_eq!(wake_input["event"]["kind"], "deadline");
    let completed = wake_input["completed"].as_array().unwrap();
    assert_eq!(completed.len(), 1);
    assert_eq!(completed[0]["slot"], "behavior");
    assert_eq!(completed[0]["state"], "succeeded");
    assert!(completed[0]["cursor"].as_u64().unwrap() < wake_input["waitCursor"].as_u64().unwrap());
    call(
        &app,
        "POST",
        &format!("{path}/cancel"),
        ADMIN,
        Value::Null,
        StatusCode::ACCEPTED,
    )
    .await;
    NEXT.request(
        &app,
        "POST",
        "complete",
        completion(&wake, SESSION, json!({"actions":[{"type":"continue"}]})),
        StatusCode::CONFLICT,
    )
    .await;
    NEXT.request(
        &app,
        "POST",
        "cleanup",
        wake["key"].clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    service.advance_reviews().await.unwrap();
    let task = call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(task["phase"], "cancelled");
    assert_eq!(task["stages"]["wake.r1"]["state"], "cancelled");
    claim_lead(&app, NEXT, StatusCode::NO_CONTENT).await;
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn runtime_checkpoints_resume_only_on_live_matching_replacement_leases() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sha2::{Digest, Sha256};

    async fn expire(database: &sqlx::PgPool, service: &Central, key: &Value) {
        let updated = sqlx::query(
            "UPDATE pika_queue_attempts SET expires_at = clock_timestamp() WHERE job_id = $1 AND generation = $2",
        )
        .bind(key["job"].as_str().unwrap())
        .bind(key["generation"].as_i64().unwrap() as i32)
        .execute(database)
        .await
        .unwrap();
        assert_eq!(updated.rows_affected(), 1);
        assert_eq!(service.reap_expired().await.unwrap(), 1);
    }

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let database = sqlx::PgPool::connect(&url).await.unwrap();
    let project = "runtime-checkpoint-project";
    let device = "runtime-checkpoint-original";
    let replacement = "runtime-checkpoint-replacement";
    let first_endpoint = format!("/v1/devices/{device}/runtime-checkpoints");
    let next_endpoint = format!("/v1/devices/{replacement}/runtime-checkpoints");
    let first_claim = format!("/v1/devices/{device}/claim");
    let next_claim = format!("/v1/devices/{replacement}/claim");
    let checkpoint_format = "fixture.v1";
    let worker = json!({
        "worker":"checkpoint-worker","profiles":["runner"],"capacity":2,
        "profile_capabilities":{"runner":["runtime.checkpoint","runtime.checkpoint-other"]},
    });
    call(
        &app,
        "PUT",
        &format!("/v1/projects/{project}"),
        ADMIN,
        json!({"name":"Runtime checkpoints"}),
        StatusCode::CREATED,
    )
    .await;
    for (device, enrollment, credential) in
        [(device, GRANT, DEVICE), (replacement, OTHER, REPLACEMENT)]
    {
        call(
            &app,
            "PUT",
            &format!("/v1/admin/devices/{device}"),
            ADMIN,
            json!({"enrollment_token":enrollment,"projects":[project],"profiles":["runner"],"capacity":2}),
            StatusCode::CREATED,
        )
        .await;
        call(
            &app,
            "POST",
            &format!("/v1/devices/{device}/enroll"),
            enrollment,
            json!({"credential":credential}),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    for (job, capability) in [
        ("checkpoint-similar-capability", "runtime.checkpoint-other"),
        ("checkpoint-resumable", "runtime.checkpoint"),
    ] {
        call(
            &app,
            "POST",
            "/v1/jobs",
            ADMIN,
            json!({"id":job,"project":project,"profile":"runner","input":{},"max_attempts":3,
                   "required_capabilities":[capability]}),
            StatusCode::CREATED,
        )
        .await;
    }
    let first_key = call(
        &app,
        "POST",
        &first_claim,
        DEVICE,
        worker.clone(),
        StatusCode::OK,
    )
    .await["key"]
        .clone();
    assert_eq!(first_key["job"], "checkpoint-similar-capability");

    let query = |key: &Value, format: &str| json!({"key":key,"format":format});
    let snapshot = |key: &Value, sequence, text: &str| {
        json!({"key":key,"format":checkpoint_format,"sequence":sequence,
               "sha256":hex::encode(Sha256::digest(text)),"bodyBase64":STANDARD.encode(text)})
    };
    call(
        &app,
        "POST",
        &first_endpoint,
        DEVICE,
        query(&first_key, checkpoint_format),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "PUT",
        &first_endpoint,
        DEVICE,
        snapshot(&first_key, 1, "not allowed"),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "POST",
        &format!("/v1/devices/{device}/complete"),
        DEVICE,
        json!({"key":first_key,"result":{"state":"succeeded","output":{}}}),
        StatusCode::NO_CONTENT,
    )
    .await;

    let key = call(
        &app,
        "POST",
        &first_claim,
        DEVICE,
        worker.clone(),
        StatusCode::OK,
    )
    .await["key"]
        .clone();
    assert_eq!(key["job"], "checkpoint-resumable");
    assert_eq!(key["generation"], 1);
    let load = query(&key, checkpoint_format);
    call(
        &app,
        "POST",
        &first_endpoint,
        REPLACEMENT,
        load.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    call(
        &app,
        "POST",
        &first_endpoint,
        DEVICE,
        load.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;
    let initial = snapshot(&key, 1, "first state");
    for (field, value) in [
        ("sha256", json!("0".repeat(64))),
        ("bodyBase64", json!("#")),
        ("sequence", json!(0)),
    ] {
        let mut malformed = initial.clone();
        malformed[field] = value;
        call(
            &app,
            "PUT",
            &first_endpoint,
            DEVICE,
            malformed,
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    call(
        &app,
        "PUT",
        &first_endpoint,
        DEVICE,
        initial.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let latest = snapshot(&key, 2, "first device progress");
    for _ in 0..2 {
        call(
            &app,
            "PUT",
            &first_endpoint,
            DEVICE,
            latest.clone(),
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    let mut wrong_format = snapshot(&key, 3, "other format");
    wrong_format["format"] = json!("fixture.v2");
    for rejected in [initial, snapshot(&key, 2, "changed progress"), wrong_format] {
        call(
            &app,
            "PUT",
            &first_endpoint,
            DEVICE,
            rejected,
            StatusCode::CONFLICT,
        )
        .await;
    }
    call(
        &app,
        "POST",
        &first_endpoint,
        DEVICE,
        load.clone(),
        StatusCode::NOT_FOUND,
    )
    .await;

    expire(&database, &service, &key).await;
    drop(app);
    drop(service);
    let service = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap();
    let app = service.router();
    let next = call(
        &app,
        "POST",
        &next_claim,
        REPLACEMENT,
        worker.clone(),
        StatusCode::OK,
    )
    .await["key"]
        .clone();
    assert_eq!(next["job"], key["job"]);
    assert_eq!(next["generation"], 2);
    call(
        &app,
        "POST",
        &first_endpoint,
        DEVICE,
        load,
        StatusCode::CONFLICT,
    )
    .await;
    call(
        &app,
        "PUT",
        &first_endpoint,
        DEVICE,
        snapshot(&key, 3, "stale write"),
        StatusCode::CONFLICT,
    )
    .await;
    let next_load = query(&next, checkpoint_format);
    call(
        &app,
        "POST",
        &next_endpoint,
        REPLACEMENT,
        query(&next, "fixture.v2"),
        StatusCode::CONFLICT,
    )
    .await;
    let restored = call(
        &app,
        "POST",
        &next_endpoint,
        REPLACEMENT,
        next_load.clone(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        restored,
        json!({"generation":1,"sequence":2,"format":checkpoint_format,
               "sha256":latest["sha256"],"bodyBase64":latest["bodyBase64"]})
    );
    sqlx::query(
        "UPDATE pika_device_registry SET projects = ARRAY['another-project'] WHERE id = $1",
    )
    .bind(replacement)
    .execute(&database)
    .await
    .unwrap();
    call(
        &app,
        "POST",
        &next_endpoint,
        REPLACEMENT,
        next_load.clone(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    sqlx::query("UPDATE pika_device_registry SET projects = ARRAY[$2] WHERE id = $1")
        .bind(replacement)
        .bind(project)
        .execute(&database)
        .await
        .unwrap();
    call(
        &app,
        "PUT",
        &next_endpoint,
        REPLACEMENT,
        snapshot(&next, 1, "too early"),
        StatusCode::CONFLICT,
    )
    .await;
    let advanced = snapshot(&next, 3, "second device progress");
    call(
        &app,
        "PUT",
        &next_endpoint,
        REPLACEMENT,
        advanced.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;

    expire(&database, &service, &next).await;
    let newest =
        call(&app, "POST", &first_claim, DEVICE, worker, StatusCode::OK).await["key"].clone();
    assert_eq!(newest["job"], key["job"]);
    assert_eq!(newest["generation"], 3);
    let restored = call(
        &app,
        "POST",
        &first_endpoint,
        DEVICE,
        query(&newest, checkpoint_format),
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        restored,
        json!({"generation":2,"sequence":3,"format":checkpoint_format,
               "sha256":advanced["sha256"],"bodyBase64":advanced["bodyBase64"]})
    );
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn implementation_budget_hold_releases_capacity_and_resumes_exactly_once() {
    async fn poll(app: &Router, project: &str, token: &str, instance: &str) -> Vec<Value> {
        call(
            app,
            "POST",
            &format!("/v1/project-executor/{project}/poll"),
            token,
            json!({"executorId":"solver","localInstance":instance}),
            StatusCode::OK,
        )
        .await["tasks"]
            .as_array()
            .unwrap()
            .clone()
    }

    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let project = "implementation-budget";
    let competing_project = "implementation-budget-other";
    let instance = "1".repeat(32);
    let competing_instance = "2".repeat(32);
    let config = json!({
        project: {"executorId":"solver","token":GRANT},
        competing_project: {"executorId":"solver","token":OTHER},
    })
    .to_string();
    let open = || async {
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .with_implementation_executors(&config)
            .unwrap()
            .with_implementation_concurrency(1)
            .unwrap()
            .with_execution_concurrency(1)
            .unwrap()
            .router()
    };
    let app = open().await;
    let mut tasks = Vec::new();
    for project in [project, competing_project] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{project}"),
            ADMIN,
            json!({"name":project}),
            StatusCode::CREATED,
        )
        .await;
        let task = call(
            &app,
            "POST",
            "/v1/tasks",
            ADMIN,
            json!({"project":project,"requestId":project,"outcome":"Implement the change."}),
            StatusCode::ACCEPTED,
        )
        .await;
        tasks.push(task["id"].as_str().unwrap().to_owned());
    }
    let budget = format!("/v1/projects/{project}/budget");
    call(
        &app,
        "PUT",
        &budget,
        ADMIN,
        json!({"limitNanoUsd":100}),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "PUT",
        "/v1/admin/model-rates",
        ADMIN,
        json!({"provider":"implementation-budget","model":"test","version":"v1",
               "nanoUsdPerToken":{"input":10,"output":20,"cacheRead":0,"cacheWrite":0}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let estimate = |input, output| {
        json!({"provider":"implementation-budget","model":"test","version":"v1",
               "estimate":{"input":input,"output":output,"cacheRead":0,"cacheWrite":0}})
    };
    let admin_request = format!("/v1/projects/{project}/model-requests/existing");
    let mut competing_reservation = estimate(4, 0);
    competing_reservation["run"] = json!("existing");
    call(
        &app,
        "PUT",
        &format!("{admin_request}/reservation"),
        ADMIN,
        competing_reservation,
        StatusCode::NO_CONTENT,
    )
    .await;

    let assignments = poll(&app, project, GRANT, &instance).await;
    assert_eq!(assignments[0]["id"], tasks[0]);
    assert!(
        poll(&app, competing_project, OTHER, &competing_instance)
            .await
            .is_empty()
    );
    let assignment = &assignments[0];
    let mut request = estimate(3, 2);
    request["executorId"] = json!("solver");
    request["localInstance"] = json!(instance);
    request["localRequestId"] = assignment["localRequest"]["requestId"].clone();
    let reservation =
        format!("/v1/project-executor/{project}/model-requests/held-call/reservation");
    let denial = call(
        &app,
        "PUT",
        &reservation,
        GRANT,
        request.clone(),
        StatusCode::PAYMENT_REQUIRED,
    )
    .await;
    assert_eq!(denial["requiredNanoUsd"], "70");
    let hold_id = "3".repeat(32);
    let hold = json!({"id":hold_id,"requiredNanoUsd":denial["requiredNanoUsd"]});
    let request_id = assignment["localRequest"]["requestId"].as_str().unwrap();
    let trace = assignment["traceparent"]
        .as_str()
        .unwrap()
        .split('-')
        .nth(1)
        .unwrap();
    let session = format!("task-{request_id}-correctness-{}", "d".repeat(32));
    let hash = "c".repeat(64);
    let review = json!({"workflow":"strict","slot":"source","focus":"correctness","approved":true,
        "reason":"The candidate stays within scope.","patchSha256":hash,"sessionId":session});
    let span = json!({"role":"correctness","sessionId":session,"state":"succeeded",
        "startedAtMs":1,"finishedAtMs":3,
        "toolSpans":[{"name":"read","state":"succeeded","startedAtMs":1,"finishedAtMs":2}]});
    let waiting = json!({"phase":"waiting","state":"waiting","resumeProtected":true,"budgetHold":hold,
    "traceId":trace,"revision":"a".repeat(40),"resultTree":"b".repeat(40),"patchSha256":hash,
    "resultDiff":"Reviewed fixture patch","implementationReviews":[review],"implementationSpans":[span],
    "implementationReviewPlan":{"name":"strict","concurrency":2,"slots":[
        {"id":"source","role":"correctness"},{"id":"coverage","role":"tests"}
    ]}});
    let sync = format!("/v1/project-executor/{project}/{}/sync", tasks[0]);
    let phase_event =
        |cursor, phase: &str, state: &str| json!({"cursor":cursor,"phase":phase,"state":state});
    let report = |instance: &str, after, events: Value, observation: &Value| json!({"executorId":"solver","localInstance":instance,"after":after,"events":events,"observation":observation});
    let pause = json!([
        phase_event(1, "delegated", "running"),
        phase_event(2, "waiting", "waiting")
    ]);
    let mut malformed = waiting.clone();
    malformed["budgetHold"]["requiredNanoUsd"] = json!("070");
    call(
        &app,
        "POST",
        &sync,
        GRANT,
        report(&instance, 0, pause.clone(), &malformed),
        StatusCode::BAD_REQUEST,
    )
    .await;
    call(
        &app,
        "POST",
        &sync,
        GRANT,
        report(&instance, 0, pause, &waiting),
        StatusCode::NO_CONTENT,
    )
    .await;
    let detail = format!("/v1/tasks/{}", tasks[0]);
    let status = call(&app, "GET", &detail, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(status["budgetHold"], hold);
    assert_eq!(status["state"], "waiting");
    assert!(status["question"].is_null());
    for field in [
        "implementationReviews",
        "implementationSpans",
        "implementationReviewPlan",
    ] {
        assert_eq!(status[field], waiting[field]);
    }
    call(
        &app,
        "POST",
        &sync,
        GRANT,
        report(&instance, 2, json!([]), &waiting),
        StatusCode::NO_CONTENT,
    )
    .await;
    for (field, replacement) in [
        ("implementationReviews", json!([])),
        (
            "implementationReviews",
            json!([{
                "focus":"tests","approved":true,"reason":"Unslotted review.","patchSha256":hash,
                "workflow":"strict","slot":"coverage",
                "sessionId":format!("task-{request_id}-tests-{}", "e".repeat(32))
            }]),
        ),
        ("implementationSpans", json!([])),
        ("patchSha256", json!("f".repeat(64))),
    ] {
        let mut altered = waiting.clone();
        altered[field] = replacement;
        call(
            &app,
            "POST",
            &sync,
            GRANT,
            report(&instance, 2, json!([]), &altered),
            StatusCode::CONFLICT,
        )
        .await;
    }
    let question = json!({"phase":"waiting","state":"waiting","resumeProtected":true,
                          "question":{"id":"unrelated","question":"Proceed?","reason":"Separate question."}});
    call(
        &app,
        "POST",
        &sync,
        GRANT,
        report(&instance, 2, json!([]), &question),
        StatusCode::CONFLICT,
    )
    .await;
    let blocked = poll(&app, project, GRANT, &instance).await;
    assert_eq!(blocked[0]["id"], tasks[0]);
    assert!(blocked[0].get("resumeBudget").is_none());
    assert_eq!(
        poll(&app, competing_project, OTHER, &competing_instance).await[0]["id"],
        tasks[1]
    );

    call(
        &app,
        "PUT",
        &format!("{admin_request}/settlement"),
        ADMIN,
        json!({"usage":{"input":1,"output":0,"cacheRead":0,"cacheWrite":0}}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let blocked = poll(&app, project, GRANT, &instance).await;
    assert!(blocked[0].get("resumeBudget").is_none());
    let competing_sync = format!("/v1/project-executor/{competing_project}/{}/sync", tasks[1]);
    call(
        &app,
        "POST",
        &competing_sync,
        OTHER,
        report(
            &competing_instance,
            0,
            json!([phase_event(1, "failed", "failed")]),
            &json!({"phase":"failed","state":"failed"}),
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    let grant = poll(&app, project, GRANT, &instance).await;
    assert_eq!(grant[0]["id"], tasks[0]);
    assert_eq!(grant[0]["resumeBudget"], hold_id);
    assert_eq!(grant[0]["resumeToken"], assignment["resumeToken"]);
    assert_eq!(grant[0]["after"], 2);
    drop(app);
    let restarted = open().await;
    assert_eq!(poll(&restarted, project, GRANT, &instance).await, grant);
    call(
        &restarted,
        "POST",
        "/v1/tasks",
        ADMIN,
        json!({"project":competing_project,"requestId":"while-resuming","outcome":"Wait for capacity."}),
        StatusCode::ACCEPTED,
    )
    .await;
    let stale_wait = json!({"phase":"waiting","state":"waiting","resumeProtected":true});
    for stale in [&waiting, &stale_wait] {
        call(
            &restarted,
            "POST",
            &sync,
            GRANT,
            report(&instance, 2, json!([]), stale),
            StatusCode::NO_CONTENT,
        )
        .await;
        assert!(
            poll(&restarted, competing_project, OTHER, &competing_instance)
                .await
                .is_empty()
        );
    }
    assert_eq!(poll(&restarted, project, GRANT, &instance).await, grant);

    let running = json!({"phase":"delegated","state":"running"});
    call(
        &restarted,
        "POST",
        &sync,
        GRANT,
        report(
            &instance,
            2,
            json!([phase_event(3, "delegated", "running")]),
            &running,
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    let resumed = poll(&restarted, project, GRANT, &instance).await;
    assert_eq!(resumed[0]["id"], tasks[0]);
    assert!(resumed[0].get("resumeBudget").is_none());
    let status = call(
        &restarted,
        "GET",
        &detail,
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(status["state"], "running");
    assert!(status.get("budgetHold").is_none());
    call(
        &restarted,
        "PUT",
        &reservation,
        GRANT,
        request.clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let summary = call(
        &restarted,
        "GET",
        &budget,
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(summary["budget"]["reservedNanoUsd"], "70");
    assert_eq!(summary["budget"]["availableNanoUsd"], "20");

    let new_reservation =
        format!("/v1/project-executor/{project}/model-requests/held-again/reservation");
    let denial = call(
        &restarted,
        "PUT",
        &new_reservation,
        GRANT,
        request,
        StatusCode::PAYMENT_REQUIRED,
    )
    .await;
    let mut held_again = waiting.clone();
    held_again["budgetHold"] =
        json!({"id":"4".repeat(32),"requiredNanoUsd":denial["requiredNanoUsd"]});
    call(
        &restarted,
        "POST",
        &sync,
        GRANT,
        report(
            &instance,
            3,
            json!([phase_event(4, "waiting", "waiting")]),
            &held_again,
        ),
        StatusCode::NO_CONTENT,
    )
    .await;
    let competing = poll(&restarted, competing_project, OTHER, &competing_instance).await;
    assert_eq!(competing[0]["id"], "implementation-while-resuming");
    call(
        &restarted,
        "POST",
        &format!("{detail}/cancel"),
        ADMIN,
        json!({}),
        StatusCode::ACCEPTED,
    )
    .await;
    let cancellation = poll(&restarted, project, GRANT, &instance).await;
    assert_eq!(cancellation[0]["action"]["kind"], "cancel");
    assert!(cancellation[0].get("resumeBudget").is_none());
    let mut cancelled = held_again;
    cancelled["phase"] = json!("cancelled");
    cancelled["state"] = json!("cancelled");
    cancelled.as_object_mut().unwrap().remove("budgetHold");
    let mut receipt = report(
        &instance,
        4,
        json!([phase_event(5, "cancelled", "cancelled")]),
        &cancelled,
    );
    receipt["actionId"] = cancellation[0]["action"]["id"].clone();
    call(
        &restarted,
        "POST",
        &sync,
        GRANT,
        receipt,
        StatusCode::NO_CONTENT,
    )
    .await;
    let status = call(
        &restarted,
        "GET",
        &detail,
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(status["state"], "cancelled");
    assert!(status.get("budgetHold").is_none());
    for field in [
        "implementationReviews",
        "implementationSpans",
        "implementationReviewPlan",
    ] {
        assert_eq!(status[field], waiting[field]);
    }
    assert_eq!(
        poll(&restarted, competing_project, OTHER, &competing_instance).await,
        competing
    );
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn project_device_presence_distinguishes_worker_loss_from_device_disconnect() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let app = Central::connect(&url, ADMIN, Duration::from_secs(30))
        .await
        .unwrap()
        .router();
    let db = sqlx::PgPool::connect(&url).await.unwrap();
    let project = "presence-project";
    let other = "presence-other";
    let path = format!("/v1/projects/{project}/devices");
    for id in [project, other] {
        call(
            &app,
            "PUT",
            &format!("/v1/projects/{id}"),
            ADMIN,
            json!({"name":id}),
            StatusCode::CREATED,
        )
        .await;
    }
    let visible = "/v1/admin/devices/presence-visible";
    let grant = "a1".repeat(32);
    let hidden_grant = "a2".repeat(32);
    let credential = "a3".repeat(32);
    for (uri, enrollment, projects) in [
        (visible, &grant, json!([project, other])),
        (
            "/v1/admin/devices/presence-hidden",
            &hidden_grant,
            json!([other]),
        ),
    ] {
        call(&app,"PUT",uri,ADMIN,json!({"enrollment_token":enrollment,"projects":projects,"profiles":["tests"],"capacity":2}),StatusCode::CREATED).await;
    }
    call(
        &app,
        "GET",
        &path,
        &credential,
        Value::Null,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let pending = call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(pending["staleAfterMs"], 30_000);
    assert_eq!(pending["devices"].as_array().unwrap().len(), 1);
    assert_eq!(pending["devices"][0]["status"], "pending");
    assert_eq!(pending["devices"][0]["grantVersion"], 1);
    call(
        &app,
        "POST",
        "/v1/devices/presence-visible/enroll",
        &grant,
        json!({"credential":credential}),
        StatusCode::NO_CONTENT,
    )
    .await;
    let claim = "/v1/devices/presence-visible/claim";
    let setup_path = "/v1/devices/presence-visible/setup-status";
    let runtime = json!({"kind":"runtime","mode":"enrollment_only"});
    call(&app, "POST", setup_path, &grant, runtime.clone(), StatusCode::UNAUTHORIZED).await;
    call(&app, "POST", setup_path, &credential, runtime, StatusCode::NO_CONTENT).await;
    call(&app, "POST", setup_path, &credential,
        json!({"kind":"provider_check","outcome":"failed","reason":"credentials"}), StatusCode::NO_CONTENT).await;
    let failed = call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(failed["devices"][0]["setup"]["provider"]["reason"], "credentials");
    call(&app, "POST", setup_path, &credential,
        json!({"kind":"provider_check","outcome":"passed"}), StatusCode::NO_CONTENT).await;
    let setup = call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(setup["devices"][0]["status"], "disconnected");
    assert_eq!(setup["devices"][0]["setup"]["runtime"]["mode"], "enrollment_only");
    assert_eq!(setup["devices"][0]["setup"]["provider"]["outcome"], "passed");
    assert!(setup["devices"][0]["setup"]["provider"].get("reason").is_none());
    let advert = |worker| json!({"worker":worker,"profiles":["tests"],"capacity":2,"profile_capabilities":{"tests":["platform.linux"]}});
    call(
        &app,
        "POST",
        claim,
        &credential,
        advert("idle"),
        StatusCode::NO_CONTENT,
    )
    .await;
    call(&app,"POST","/v1/jobs",ADMIN,json!({"id":"presence-private-task","project":other,"profile":"tests","input":{},"max_attempts":1}),StatusCode::CREATED).await;
    let lease = call(
        &app,
        "POST",
        claim,
        &credential,
        advert("busy"),
        StatusCode::OK,
    )
    .await;
    let view = call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
    assert!(!view.to_string().contains("presence-private-task"));
    let device = &view["devices"][0];
    assert_eq!(device["id"], "presence-visible");
    assert_eq!(device["status"], "online");
    assert_eq!(device["capacity"], 2);
    assert_eq!(device["activeSlots"], 1);
    assert_eq!(device["availableSlots"], 1);
    assert_eq!(device["workers"][0]["id"], "busy");
    assert_eq!(device["workers"][0]["active"], false);
    let owning_project = call(
        &app,
        "GET",
        &format!("/v1/projects/{other}/devices"),
        ADMIN,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    let shared_device = owning_project["devices"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["id"] == "presence-visible")
        .unwrap();
    assert_eq!(shared_device["workers"][0]["active"], true);
    assert_eq!(
        device["workers"][0]["profileCapabilities"],
        json!({"tests":["platform.linux"]})
    );

    sqlx::query(
        "UPDATE pika_device_workers SET last_seen_at='2000-01-01' WHERE device='presence-visible'",
    )
    .execute(&db)
    .await
    .unwrap();
    call(
        &app,
        "POST",
        "/v1/devices/presence-visible/renew",
        &credential,
        lease["key"].clone(),
        StatusCode::NO_CONTENT,
    )
    .await;
    let partial = call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
    let device = &partial["devices"][0];
    assert_eq!(device["status"], "online");
    assert_eq!(device["workers"][0]["status"], "online");
    assert_eq!(device["workers"][1]["status"], "stale");
    assert_eq!(device["availableSlots"], 0);

    sqlx::query("UPDATE pika_device_workers SET last_seen_at='2000-01-01' WHERE device='presence-visible' AND worker='busy'").execute(&db).await.unwrap();
    sqlx::query("UPDATE pika_queue_attempts SET expires_at=statement_timestamp() WHERE job_id='presence-private-task'").execute(&db).await.unwrap();
    let stale = call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
    let device = &stale["devices"][0];
    assert_eq!(device["status"], "disconnected");
    assert_eq!(device["activeSlots"], 0);
    assert_eq!(device["availableSlots"], 0);
    call(
        &app,
        "DELETE",
        visible,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    let revoked = call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(revoked["devices"][0]["status"], "revoked");
    assert!(revoked["devices"][0]["setup"].is_null());
    call(&app, "POST", setup_path, &credential,
        json!({"kind":"provider_check","outcome":"failed"}), StatusCode::UNAUTHORIZED).await;
    let replacement = "a6".repeat(32);
    let replacement_grant = json!({"enrollment_token":replacement,"projects":[project, other],"profiles":["tests"],"capacity":2});
    call(
        &app,
        "PUT",
        visible,
        ADMIN,
        replacement_grant.clone(),
        StatusCode::CREATED,
    )
    .await;
    call(
        &app,
        "PUT",
        visible,
        ADMIN,
        replacement_grant,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "DELETE",
        &format!("{visible}/grants/1"),
        ADMIN,
        Value::Null,
        StatusCode::PRECONDITION_FAILED,
    )
    .await;
    let pending = call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(pending["devices"][0]["grantVersion"], 2);
    assert_eq!(pending["devices"][0]["status"], "pending");
    let current = format!("{visible}/grants/2");
    call(
        &app,
        "DELETE",
        &current,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    call(
        &app,
        "DELETE",
        &current,
        ADMIN,
        Value::Null,
        StatusCode::NO_CONTENT,
    )
    .await;
    let revoked = call(&app, "GET", &path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(revoked["devices"][0]["status"], "revoked");
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn unweighted_executor_assignment_does_not_reuse_an_inactive_reservation() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let first = "weighted-executor-first";
    let second = "weighted-executor-second";
    let first_instance = "1".repeat(32);
    let second_instance = "2".repeat(32);
    let executors = json!({
        first: {"executorId":"solver","token":GRANT},
        second: {"executorId":"solver","token":OTHER},
    })
    .to_string();
    let limit = json!({"cpuPercent":100,"memoryBytes":4096,"maxProcesses":16});
    let weight = json!({"cpuPercent":50,"memoryBytes":2048,"maxProcesses":8});
    let policy = json!({
        "limit":limit,
        "projectExecutors":{first:{"solver":weight},second:{"solver":weight}},
    })
    .to_string();
    let open = || async {
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .with_implementation_executors(&executors)
            .unwrap()
    };
    let weighted = open()
        .await
        .with_execution_resource_policy(&policy)
        .unwrap()
        .router();
    let unweighted = open().await.router();
    for project in [first, second] {
        call(
            &weighted,
            "PUT",
            &format!("/v1/projects/{project}"),
            ADMIN,
            json!({"name":project}),
            StatusCode::CREATED,
        )
        .await;
    }

    let submit = async |project: &str, request: &str| {
        call(
            &weighted,
            "POST",
            "/v1/tasks",
            ADMIN,
            json!({"project":project,"requestId":request,"outcome":"Implement the change."}),
            StatusCode::ACCEPTED,
        )
        .await["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let poll = async |app: &Router, project: &str, token: &str, instance: &str| {
        call(
            app,
            "POST",
            &format!("/v1/project-executor/{project}/poll"),
            token,
            json!({"executorId":"solver","localInstance":instance}),
            StatusCode::OK,
        )
        .await["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|task| task["id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    let finish = async |project: &str, id: &str, token: &str, instance: &str| {
        call(
            &weighted,
            "POST",
            &format!("/v1/project-executor/{project}/{id}/sync"),
            token,
            json!({
                "executorId":"solver","localInstance":instance,"after":0,
                "events":[{"cursor":1,"phase":"failed","state":"failed"}],
                "observation":{"phase":"failed","state":"failed"},
            }),
            StatusCode::NO_CONTENT,
        )
        .await;
    };

    let initial = submit(first, "previous-weighted-period").await;
    assert_eq!(
        poll(&weighted, first, GRANT, &first_instance).await,
        [initial.clone()]
    );
    let shared = submit(first, "share-weighted-period").await;
    let assignments = poll(&unweighted, first, GRANT, &first_instance).await;
    assert_eq!(assignments.len(), 2);
    assert!(assignments.contains(&initial) && assignments.contains(&shared));
    finish(first, &initial, GRANT, &first_instance).await;

    let fits = submit(second, "shares-resource-limit").await;
    assert_eq!(
        poll(&weighted, second, OTHER, &second_instance).await,
        [fits.clone()]
    );
    finish(second, &fits, OTHER, &second_instance).await;
    finish(first, &shared, GRANT, &first_instance).await;

    let no_reservation = submit(first, "new-unweighted-period").await;
    assert_eq!(
        poll(&unweighted, first, GRANT, &first_instance).await,
        [no_reservation.clone()]
    );
    let gated = submit(second, "wait-for-known-resources").await;
    assert!(
        poll(&weighted, second, OTHER, &second_instance)
            .await
            .is_empty()
    );
    finish(first, &no_reservation, GRANT, &first_instance).await;
    assert_eq!(
        poll(&weighted, second, OTHER, &second_instance).await,
        [gated]
    );
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn project_skill_selections_survive_idempotent_admission_and_executor_dispatch() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let project = "skill-selection";
    let executors = json!({project: {"executorId":"solver","token":GRANT}}).to_string();
    let open = || async {
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .with_implementation_executors(&executors)
            .unwrap()
            .router()
    };
    let app = open().await;
    call(
        &app,
        "PUT",
        &format!("/v1/projects/{project}"),
        ADMIN,
        json!({"name":project}),
        StatusCode::CREATED,
    )
    .await;

    let legacy = json!({"requestId":"skill-legacy","project":project,"outcome":"Keep the existing defaults."});
    let original = call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        legacy.clone(),
        StatusCode::ACCEPTED,
    )
    .await;
    let mut empty = legacy.clone();
    empty["skills"] = json!({});
    let replay = call(&app, "POST", "/v1/tasks", ADMIN, empty, StatusCode::OK).await;
    assert_eq!(original["id"], replay["id"]);
    assert!(replay["taskRequest"].get("skills").is_none());

    let mut selected =
        json!({"requestId":"skill-override","project":project,"outcome":"Use the chosen skills."});
    let skills = json!({"implementation":["verification","small-patch"],"reviewer":[]});
    selected["skills"] = skills.clone();
    let result = call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        selected.clone(),
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(result["taskRequest"]["skills"], skills);

    let app = open().await;
    assert_eq!(
        call(
            &app,
            "POST",
            "/v1/tasks",
            ADMIN,
            selected.clone(),
            StatusCode::OK
        )
        .await["id"],
        result["id"]
    );
    let mut changed = selected.clone();
    changed["skills"]
        .as_object_mut()
        .unwrap()
        .remove("reviewer");
    call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        changed,
        StatusCode::CONFLICT,
    )
    .await;

    let poll = async |query: &str| {
        call(
            &app,
            "POST",
            &format!("/v1/project-executor/{project}/poll{query}"),
            GRANT,
            json!({"executorId":"solver","localInstance":"a".repeat(32)}),
            StatusCode::OK,
        )
        .await
    };
    for query in ["", "?projectTaskSkills=false"] {
        let assignments = poll(query).await;
        let entries = assignments["tasks"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["id"], original["id"]);
    }
    let database = sqlx::PgPool::connect(&url).await.unwrap();
    let filtered: (bool, bool) = sqlx::query_as(
        "SELECT dispatched,execution_slot FROM pika_implementation_tasks WHERE id=$1",
    )
    .bind(result["id"].as_str().unwrap())
    .fetch_one(&database)
    .await
    .unwrap();
    assert_eq!(filtered, (false, false));
    let task_path = format!("/v1/tasks/{}", result["id"].as_str().unwrap());
    let detail = async || call(&app, "GET", &task_path, ADMIN, Value::Null, StatusCode::OK).await;
    assert_eq!(detail().await["queueBlock"], json!({"reason":"executor_upgrade","features":["skills"]}));
    sqlx::query("UPDATE pika_implementation_executor_bindings SET last_poll_at=clock_timestamp()-interval '3 minutes' WHERE project=$1")
        .bind(project).execute(&database).await.unwrap();
    assert!(detail().await.get("queueBlock").is_none());

    let assignments = poll("?projectTaskSkills=true").await;
    let tasks = assignments["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 2);
    let local = |id: &Value| &tasks.iter().find(|task| &task["id"] == id).unwrap()["localRequest"];
    assert_eq!(local(&result["id"])["skills"], skills);
    assert!(detail().await.get("queueBlock").is_none());
    assert!(local(&original["id"]).get("skills").is_none());
    let old = poll("").await;
    let entries = old["tasks"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["id"], original["id"]);

    for invalid in [
        json!(null),
        json!({"operator":null}),
        json!({"tests":[]}),
        json!({"reviewer":["duplicate","duplicate"]}),
    ] {
        let mut malformed = selected.clone();
        malformed["skills"] = invalid;
        call(
            &app,
            "POST",
            "/v1/tasks",
            ADMIN,
            malformed,
            StatusCode::UNPROCESSABLE_ENTITY,
        )
        .await;
    }
    let duplicate = Request::builder()
        .method("POST")
        .uri("/v1/tasks")
        .header("authorization", format!("Bearer {ADMIN}"))
        .header("content-type", "application/json")
        .body(Body::from(r#"{"requestId":"skill-duplicate","project":"skill-selection","outcome":"Invalid duplicate role.","skills":{"operator":[],"operator":[]}}"#))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(duplicate).await.unwrap().status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );

    let mut review = json!({"requestId":"review-skills","project":project,"outcome":"Review the patch.","skills":{"reviewer":[]}});
    let review_input = json!({"revision":"a".repeat(40),"patch":"diff --git a/a b/a\nnew file mode 100644\nindex 0000000..e69de29\n"});
    review["review"] = review_input.clone();
    call(
        &app,
        "POST",
        "/v1/tasks",
        ADMIN,
        review,
        StatusCode::BAD_REQUEST,
    )
    .await;
    let mut standalone = review_input;
    standalone["id"] = json!("standalone-skills");
    standalone["project"] = json!(project);
    standalone["prompt"] = json!("Review the patch.");
    standalone["skills"] = json!({"reviewer":[]});
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        standalone,
        StatusCode::BAD_REQUEST,
    )
    .await;
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_CENTRAL_TEST_DATABASE"]
async fn project_sandbox_restrictions_survive_replay_and_fence_executor_slot_admission() {
    let url = env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
    let project = "sandbox-selection";
    let executors = json!({project: {"executorId":"solver","token":GRANT}}).to_string();
    let open = || async {
        Central::connect(&url, ADMIN, Duration::from_secs(30))
            .await
            .unwrap()
            .with_implementation_executors(&executors)
            .unwrap()
            .router()
    };
    let app = open().await;
    call(
        &app,
        "PUT",
        &format!("/v1/projects/{project}"),
        ADMIN,
        json!({"name":project}),
        StatusCode::CREATED,
    )
    .await;
    let restrictions = json!({"implementation":{
        "tools":["read","edit"],
        "timeoutMs":10000,
        "resources":{"cpuPercent":50}
    }});
    let submit = async |app: &Router, payload: Value, status| {
        call(app, "POST", "/v1/tasks", ADMIN, payload, status).await
    };
    let restricted = json!({"requestId":"sandbox-override","project":project,
        "outcome":"Apply bounded restrictions.","sandbox":restrictions});
    let restricted_id = submit(&app, restricted.clone(), StatusCode::ACCEPTED).await;
    assert_eq!(restricted_id["taskRequest"]["sandbox"], restrictions);
    let legacy = json!({"requestId":"sandbox-legacy","project":project,"outcome":"Use defaults."});
    let legacy_id = submit(&app, legacy.clone(), StatusCode::ACCEPTED).await;
    let with_skills = json!({"requestId":"sandbox-skills","project":project,
        "outcome":"Select project skills.","skills":{"operator":[]}});
    let skills_id = submit(&app, with_skills, StatusCode::ACCEPTED).await;
    let with_both = json!({"requestId":"sandbox-both","project":project,
        "outcome":"Select skills with explicit restrictions.","skills":{"operator":[]},
        "sandbox":restrictions});
    let both_id = submit(&app, with_both, StatusCode::ACCEPTED).await;

    let app = open().await;
    let replay = submit(&app, restricted.clone(), StatusCode::OK).await;
    assert_eq!(replay["id"], restricted_id["id"]);
    assert_eq!(replay["taskRequest"]["sandbox"], restrictions);
    let mut changed = restricted;
    changed["sandbox"]["implementation"]["timeoutMs"] = json!(20000);
    submit(&app, changed, StatusCode::CONFLICT).await;
    let mut empty = legacy;
    for absence in [
        json!({}),
        json!({"implementation":{}}),
        json!({"reviewer":{"resources":{}}}),
    ] {
        empty["sandbox"] = absence;
        let replay = submit(&app, empty.clone(), StatusCode::OK).await;
        assert_eq!(replay["id"], legacy_id["id"]);
        assert!(replay["taskRequest"].get("sandbox").is_none());
    }

    let poll = async |query: &str| {
        call(
            &app,
            "POST",
            &format!("/v1/project-executor/{project}/poll{query}"),
            GRANT,
            json!({"executorId":"solver","localInstance":"a".repeat(32)}),
            StatusCode::OK,
        )
        .await
    };
    let ids = [
        legacy_id["id"].as_str().unwrap(),
        skills_id["id"].as_str().unwrap(),
        restricted_id["id"].as_str().unwrap(),
        both_id["id"].as_str().unwrap(),
    ];
    let assigned_ids = |assignments: &Value| {
        assignments["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|task| task["id"].as_str().unwrap().to_owned())
            .collect::<std::collections::BTreeSet<_>>()
    };
    let db = sqlx::PgPool::connect(&url).await.unwrap();
    for (query, admitted) in [
        ("", &ids[..1]),
        (
            "?projectTaskSkills=true&projectTaskSandbox=false",
            &ids[..2],
        ),
    ] {
        let assignments = poll(query).await;
        assert_eq!(
            assigned_ids(&assignments),
            admitted.iter().map(|id| (*id).to_owned()).collect()
        );
        let filtered: Vec<(bool, bool)> = sqlx::query_as(
            "SELECT dispatched,execution_slot FROM pika_implementation_tasks WHERE id=ANY($1)",
        )
        .bind(&ids[2..])
        .fetch_all(&db)
        .await
        .unwrap();
        assert_eq!(filtered, [(false, false), (false, false)]);
    }

    let sandbox_only = poll("?projectTaskSandbox=true").await;
    assert_eq!(
        assigned_ids(&sandbox_only),
        [ids[0], ids[2]].into_iter().map(str::to_owned).collect()
    );
    let both = poll("?projectTaskSandbox=true&projectTaskSkills=true").await;
    assert_eq!(
        assigned_ids(&both),
        ids.into_iter().map(str::to_owned).collect()
    );
    for task in both["tasks"].as_array().unwrap() {
        if task["id"] == restricted_id["id"] || task["id"] == both_id["id"] {
            assert_eq!(task["localRequest"]["sandbox"], restrictions);
        } else {
            assert!(task["localRequest"].get("sandbox").is_none());
        }
    }
    let downgraded = poll("").await;
    assert_eq!(
        assigned_ids(&downgraded),
        [ids[0]].into_iter().map(str::to_owned).collect()
    );

    let invalid = json!({"requestId":"sandbox-invalid","project":project,
        "outcome":"Reject explicit null.","sandbox":null});
    submit(&app, invalid, StatusCode::UNPROCESSABLE_ENTITY).await;

    let review = json!({"revision":"a".repeat(40),"patch":"diff --git a/a b/a\nnew file mode 100644\nindex 0000000..e69de29\n"});
    submit(
        &app,
        json!({"requestId":"sandbox-review","project":project,"outcome":"Review.","review":review,
            "sandbox":{"operator":{"tools":[]}}}),
        StatusCode::BAD_REQUEST,
    )
    .await;
    let mut standalone = review;
    standalone["id"] = json!("standalone-sandbox");
    standalone["project"] = json!(project);
    standalone["prompt"] = json!("Review.");
    standalone["sandbox"] = json!({"operator":{"tools":[]}});
    call(
        &app,
        "POST",
        "/v1/reviews",
        ADMIN,
        standalone,
        StatusCode::BAD_REQUEST,
    )
    .await;
}
