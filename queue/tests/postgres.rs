use std::{collections::BTreeMap, env, time::Duration};

use pika_pi_queue::{
    AttemptState, Claim, CleanupConfirmation, Completion, ExecutionResources, Job, JobState,
    LeaseKey, PgQueue, Queue, QueueError,
};
use serde_json::json;
use sqlx::PgPool;

fn job(id: &str, max_attempts: i32) -> Job {
    Job {
        id: id.into(),
        project: "pika".into(),
        profile: "isolated".into(),
        required_capabilities: Vec::new(),
        input: json!({"revision":"test-base"}),
        max_attempts,
    }
}

fn worker<'a>(device: &'a str, worker: &'a str, capacity: i64) -> Claim<'a> {
    static NO_CAPABILITIES: BTreeMap<String, Vec<String>> = BTreeMap::new();
    Claim {
        device,
        worker,
        capacity,
        projects: &["pika"],
        profiles: &["isolated"],
        profile_capabilities: &NO_CAPABILITIES,
        ttl: Duration::from_secs(30),
    }
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_QUEUE_TEST_DATABASE"]
async fn queue_contract() {
    let url = env::var("PIKA_QUEUE_TEST_DATABASE").unwrap();
    let first = PgQueue::connect(&url).await.unwrap();
    let second = PgQueue::connect(&url).await.unwrap();
    let job_a = job("work-a", 3);
    assert!(first.submit(&job_a).await.unwrap());
    assert!(!second.submit(&job_a).await.unwrap());
    assert!(matches!(
        second.submit(&job("work-a", 1)).await,
        Err(QueueError::Conflict)
    ));
    assert_eq!(second.occupied_slots().await.unwrap(), 0);

    let mut wrong_profile = worker("device-b", "worker-0", 2);
    wrong_profile.profiles = &["other"];
    assert!(second.claim(wrong_profile).await.unwrap().is_none());
    let mut wrong_project = worker("device-b", "worker-0", 2);
    wrong_project.projects = &["other"];
    assert!(second.claim(wrong_project).await.unwrap().is_none());

    let (a, b) = tokio::join!(
        first.claim(worker("device-a", "worker-0", 2)),
        second.claim(worker("device-b", "worker-0", 2)),
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_ne!(a.is_some(), b.is_some());
    let first_lease = a.or(b).unwrap();
    let device = &first_lease.key.device;

    first.submit(&job("work-b", 2)).await.unwrap();
    first.submit(&job("work-c", 2)).await.unwrap();
    assert!(
        first
            .claim(worker(device, "worker-0", 2))
            .await
            .unwrap()
            .is_none()
    );
    let b = first
        .claim(worker(device, "worker-1", 2))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(b.job.id, "work-b");
    assert_eq!(second.occupied_slots().await.unwrap(), 2);
    assert!(
        second
            .claim(worker(device, "worker-2", 2))
            .await
            .unwrap()
            .is_none()
    );
    let guard = first.lock_live_lease(&b.key).await.unwrap().unwrap();
    assert_eq!(guard.project, "pika");
    assert_eq!(guard.profile, "isolated");
    assert!(guard.required_capabilities.is_empty());
    let cancelling_queue = second.clone();
    let mut cancelling = tokio::spawn(async move { cancelling_queue.cancel("work-b").await });
    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut cancelling)
            .await
            .is_err()
    );
    drop(guard);
    assert!(
        tokio::time::timeout(Duration::from_secs(2), cancelling)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    );
    assert!(first.lock_live_lease(&b.key).await.unwrap().is_none());
    assert_eq!(first.occupied_slots().await.unwrap(), 1);
    assert!(!first.cancel("work-b").await.unwrap());
    assert!(!second.renew(&b.key, Duration::from_secs(30)).await.unwrap());
    let result = Completion::Succeeded(json!({"artifact":"patch:a"}));
    assert!(matches!(
        first.complete(&b.key, &result).await,
        Err(QueueError::Conflict)
    ));
    assert_eq!(
        second.confirm_cleanup(&first_lease.key).await.unwrap(),
        CleanupConfirmation::Pending
    );
    let cancelled = first.inspect("work-b").await.unwrap().unwrap();
    assert_eq!(cancelled.state, JobState::Cancelled);
    assert!(cancelled.attempts[0].cleanup_confirmed_at_ms.is_none());
    for wrong_key in [
        LeaseKey {
            job: "missing".into(),
            ..b.key.clone()
        },
        LeaseKey {
            generation: b.key.generation + 1,
            ..b.key.clone()
        },
        LeaseKey {
            device: "other-device".into(),
            ..b.key.clone()
        },
        LeaseKey {
            worker: "other-worker".into(),
            ..b.key.clone()
        },
    ] {
        assert_eq!(
            second.confirm_cleanup(&wrong_key).await.unwrap(),
            CleanupConfirmation::Rejected
        );
    }
    assert_eq!(first.inspect("work-b").await.unwrap().unwrap(), cancelled);
    let (ack, replay) = tokio::join!(
        first.confirm_cleanup(&b.key),
        second.confirm_cleanup(&b.key)
    );
    assert_eq!(ack.unwrap(), CleanupConfirmation::Confirmed);
    assert_eq!(replay.unwrap(), CleanupConfirmation::Confirmed);
    let confirmed = first.inspect("work-b").await.unwrap().unwrap();
    let attempt = &confirmed.attempts[0];
    assert_eq!(attempt.state, AttemptState::Cancelled);
    assert!(attempt.cleanup_confirmed_at_ms.unwrap() >= attempt.finished_at_ms.unwrap());

    let mut brief = worker(device, "worker-2", 2);
    brief.ttl = Duration::from_millis(80);
    let old = first.claim(brief).await.unwrap().unwrap();
    assert_eq!(old.job.id, "work-c");
    tokio::time::sleep(Duration::from_millis(140)).await;
    assert!(first.lock_live_lease(&old.key).await.unwrap().is_none());
    assert!(
        !first
            .renew(&old.key, Duration::from_secs(30))
            .await
            .unwrap()
    );
    assert!(matches!(
        first.complete(&old.key, &result).await,
        Err(QueueError::Conflict)
    ));
    assert_eq!(
        second.confirm_cleanup(&old.key).await.unwrap(),
        CleanupConfirmation::Pending
    );
    drop(first);
    let restarted = PgQueue::connect(&url).await.unwrap();
    let fresh = restarted
        .claim(worker("device-c", "worker-0", 1))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(fresh.job, old.job);
    assert_eq!(fresh.key.generation, old.key.generation + 1);
    assert_eq!(
        restarted.confirm_cleanup(&b.key).await.unwrap(),
        CleanupConfirmation::Confirmed
    );
    assert_eq!(
        restarted.inspect("work-b").await.unwrap().unwrap(),
        confirmed
    );
    assert_eq!(restarted.events("work-b", 0).await.unwrap().len(), 3);
    let before_ack = restarted.inspect("work-c").await.unwrap().unwrap();
    assert!(before_ack.attempts[0].cleanup_confirmed_at_ms.is_none());
    assert_eq!(
        second.confirm_cleanup(&old.key).await.unwrap(),
        CleanupConfirmation::Confirmed
    );
    let after_ack = restarted.inspect("work-c").await.unwrap().unwrap();
    assert_eq!(after_ack.state, JobState::Leased);
    assert_eq!(after_ack.attempts[0].state, AttemptState::Expired);
    assert!(after_ack.attempts[0].cleanup_confirmed_at_ms.is_some());
    assert_eq!(after_ack.attempts[1], before_ack.attempts[1]);
    assert!(matches!(
        second.complete(&old.key, &result).await,
        Err(QueueError::Conflict)
    ));
    assert!(
        second
            .renew(&fresh.key, Duration::from_secs(30))
            .await
            .unwrap()
    );
    let mut other_worker = fresh.key.clone();
    other_worker.worker = "worker-1".into();
    assert!(
        !second
            .renew(&other_worker, Duration::from_secs(30))
            .await
            .unwrap()
    );
    assert!(matches!(
        second.complete(&other_worker, &result).await,
        Err(QueueError::Conflict)
    ));
    assert!(restarted.complete(&fresh.key, &result).await.unwrap());
    assert_eq!(second.occupied_slots().await.unwrap(), 1);
    assert!(!second.complete(&fresh.key, &result).await.unwrap());
    assert_eq!(
        second.confirm_cleanup(&fresh.key).await.unwrap(),
        CleanupConfirmation::Rejected
    );
    assert!(matches!(
        second
            .complete(&fresh.key, &Completion::Failed(json!({})))
            .await,
        Err(QueueError::Conflict)
    ));
    let events = second.events("work-c", 0).await.unwrap();
    assert_eq!(
        events
            .iter()
            .map(|event| event.kind.as_str())
            .collect::<Vec<_>>(),
        ["queued", "leased", "expired", "leased", "succeeded"]
    );
    assert_eq!(
        second.events("work-c", events[2].cursor).await.unwrap(),
        events[3..]
    );
    let snapshot = restarted.inspect("work-c").await.unwrap().unwrap();
    assert_eq!(snapshot.job, fresh.job);
    assert_eq!(snapshot.state, JobState::Succeeded);
    assert_eq!(snapshot.attempts.len(), 2);
    assert_eq!(snapshot.attempts[0].key, old.key);
    assert_eq!(snapshot.attempts[0].state, AttemptState::Expired);
    assert_eq!(snapshot.attempts[1].key, fresh.key);
    assert_eq!(snapshot.attempts[1].state, AttemptState::Succeeded);
    assert_eq!(
        snapshot.attempts[1].output,
        Some(json!({"artifact":"patch:a"}))
    );
    assert!(restarted.inspect("missing").await.unwrap().is_none());

    second.submit(&job("work-d", 1)).await.unwrap();
    second.claim(brief).await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(140)).await;
    assert_eq!(restarted.occupied_slots().await.unwrap(), 2);
    assert_eq!(second.reap_expired().await.unwrap(), 1);
    assert_eq!(restarted.occupied_slots().await.unwrap(), 1);
    assert!(
        restarted
            .claim(worker("device-c", "worker-0", 1))
            .await
            .unwrap()
            .is_none()
    );
    let events = second.events("work-d", 0).await.unwrap();
    assert_eq!(
        events
            .iter()
            .map(|event| event.kind.as_str())
            .collect::<Vec<_>>(),
        ["queued", "leased", "expired", "failed"]
    );

    second.submit(&job("work-e", 1)).await.unwrap();
    second.submit(&job("work-f", 1)).await.unwrap();
    let (e, f) = tokio::join!(
        second.claim(worker("device-d", "worker-0", 1)),
        restarted.claim(worker("device-d", "worker-1", 1)),
    );
    let (e, f) = (e.unwrap(), f.unwrap());
    assert_ne!(e.is_some(), f.is_some());
    let lease = e.or(f).unwrap();
    let (finished, cancelled) = tokio::join!(
        second.complete(&lease.key, &result),
        restarted.cancel(&lease.job.id),
    );
    match (finished, cancelled.unwrap()) {
        (Ok(true), false) | (Err(QueueError::Conflict), true) => {}
        outcome => panic!("expected a single terminal transition, got {outcome:?}"),
    }
    assert_eq!(restarted.events(&lease.job.id, 0).await.unwrap().len(), 3);

    blocked_jobs_preserve_attempts_and_retry_allowance(&restarted, &second).await;
    capability_requirements_survive_requeue(&restarted, &second).await;
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_QUEUE_TEST_DATABASE"]
async fn cleanup_confirmation_migrates_existing_attempts() {
    let url = isolated_queue_schema("prior_queue", "CREATE SCHEMA prior_queue").await;
    let pool = PgPool::connect(&url).await.unwrap();
    sqlx::raw_sql(include_str!("../migrations/001_lease_queue.sql"))
        .execute(&pool)
        .await
        .unwrap();
    sqlx::raw_sql(include_str!("../migrations/002_blocked_jobs.sql"))
        .execute(&pool)
        .await
        .unwrap();
    sqlx::raw_sql(
        "CREATE TABLE pika_queue_migrations (version integer PRIMARY KEY);
         INSERT INTO pika_queue_migrations VALUES (1), (2);
         INSERT INTO pika_queue_jobs (id, project, profile, input, max_attempts, generation, state)
         VALUES ('existing', 'pika', 'isolated', '{}', 2, 1, 'cancelled');
         INSERT INTO pika_queue_attempts (job_id, generation, device, worker, state, expires_at, finished_at)
         VALUES ('existing', 1, 'device-a', 'worker-0', 'cancelled', now(), now());",
    )
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    let queue = PgQueue::connect(&url).await.unwrap();
    let existing = queue.inspect("existing").await.unwrap().unwrap();
    assert!(existing.job.required_capabilities.is_empty());
    assert!(serde_json::to_value(&existing.job).unwrap()["required_capabilities"].is_null());
    assert_eq!(existing.state, JobState::Cancelled);
    assert_eq!(existing.attempts.len(), 1);
    let attempt = &existing.attempts[0];
    assert_eq!(attempt.state, AttemptState::Cancelled);
    assert!(attempt.cleanup_confirmed_at_ms.is_none());
    assert_eq!(queue.occupied_resources().await.unwrap(), None);
    assert_eq!(
        queue.confirm_cleanup(&attempt.key).await.unwrap(),
        CleanupConfirmation::Confirmed
    );
    let confirmed = queue.inspect("existing").await.unwrap().unwrap();
    assert_eq!(confirmed.state, JobState::Cancelled);
    assert!(confirmed.attempts[0].cleanup_confirmed_at_ms.is_some());
    assert_eq!(
        queue.occupied_resources().await.unwrap(),
        Some(ExecutionResources::default())
    );
}

#[tokio::test]
#[ignore = "requires a fresh PostgreSQL database in PIKA_QUEUE_TEST_DATABASE"]
async fn resource_reservations_follow_attempts_and_cleanup_across_restarts() {
    let url = isolated_queue_schema("weighted_queue", "CREATE SCHEMA weighted_queue").await;
    let queue = PgQueue::connect(&url).await.unwrap();
    let zero = ExecutionResources::default();
    let original = ExecutionResources {
        cpu_percent: 100,
        memory_bytes: 128 * 1024 * 1024,
        max_processes: 8,
    };
    let replacement = ExecutionResources {
        cpu_percent: 175,
        memory_bytes: 64 * 1024 * 1024,
        max_processes: 12,
    };
    let original_profile = BTreeMap::from([("isolated".into(), original)]);
    let replacement_profile = BTreeMap::from([("isolated".into(), replacement)]);
    assert_eq!(queue.occupied_resources().await.unwrap(), Some(zero));

    let retry = job("weighted-release", 2);
    queue.submit(&retry).await.unwrap();
    let first_worker = worker("weighted-first-device", "worker-0", 2);
    for unavailable in [
        BTreeMap::new(),
        BTreeMap::from([(
            "isolated".into(),
            ExecutionResources {
                max_processes: 0,
                ..original
            },
        )]),
        BTreeMap::from([(
            "isolated".into(),
            ExecutionResources {
                memory_bytes: 9_007_199_254_740_992,
                ..original
            },
        )]),
    ] {
        assert!(matches!(
            queue.claim_with_resources(first_worker, &unavailable).await,
            Err(QueueError::Invalid(_))
        ));
        assert_eq!(queue.occupied_resources().await.unwrap(), Some(zero));
    }
    let first = queue
        .claim_with_resources(first_worker, &original_profile)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(first.job.id, retry.id);
    assert_eq!(queue.occupied_resources().await.unwrap(), Some(original));
    assert_eq!(queue.release_device(first_worker.device).await.unwrap(), 1);
    assert_eq!(queue.occupied_resources().await.unwrap(), Some(original));
    drop(queue);

    let queue = PgQueue::connect(&url).await.unwrap();
    assert_eq!(queue.occupied_resources().await.unwrap(), Some(original));
    let replacement_worker = worker("weighted-second-device", "worker-0", 2);
    let second = queue
        .claim_with_resources(replacement_worker, &replacement_profile)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(first.key.job, second.key.job);
    assert_eq!(first.key.generation + 1, second.key.generation);
    let overlap = ExecutionResources {
        cpu_percent: 275,
        memory_bytes: 192 * 1024 * 1024,
        max_processes: 20,
    };
    assert_eq!(queue.occupied_resources().await.unwrap(), Some(overlap));
    assert!(queue.cancel(&retry.id).await.unwrap());
    assert_eq!(queue.occupied_resources().await.unwrap(), Some(overlap));

    let replica = PgQueue::connect(&url).await.unwrap();
    assert_eq!(replica.occupied_resources().await.unwrap(), Some(overlap));
    let wrong = LeaseKey {
        device: second.key.device.clone(),
        ..first.key.clone()
    };
    assert_eq!(
        replica.confirm_cleanup(&wrong).await.unwrap(),
        CleanupConfirmation::Rejected
    );
    assert_eq!(replica.occupied_resources().await.unwrap(), Some(overlap));
    for _ in 0..2 {
        assert_eq!(
            replica.confirm_cleanup(&first.key).await.unwrap(),
            CleanupConfirmation::Confirmed
        );
        assert_eq!(queue.occupied_resources().await.unwrap(), Some(replacement));
    }

    let legacy = job("unweighted-active", 1);
    queue.submit(&legacy).await.unwrap();
    let legacy_lease = queue.claim(first_worker).await.unwrap().unwrap();
    assert_eq!(replica.occupied_resources().await.unwrap(), None);
    assert!(
        queue
            .complete(&legacy_lease.key, &Completion::Succeeded(json!({})))
            .await
            .unwrap()
    );
    assert_eq!(
        replica.occupied_resources().await.unwrap(),
        Some(replacement)
    );
    assert_eq!(
        queue.confirm_cleanup(&second.key).await.unwrap(),
        CleanupConfirmation::Confirmed
    );
    assert_eq!(replica.occupied_resources().await.unwrap(), Some(zero));

    let mut compiler = job("weighted-compiler", 1);
    compiler.profile = "compiler".into();
    queue.submit(&compiler).await.unwrap();
    let alternatives = BTreeMap::from([
        ("isolated".into(), original),
        ("compiler".into(), replacement),
    ]);
    let claim = Claim {
        profiles: &["isolated", "compiler"],
        ..first_worker
    };
    let assignment = replica
        .claim_with_resources(claim, &alternatives)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(assignment.job.id, compiler.id);
    assert_eq!(queue.occupied_resources().await.unwrap(), Some(replacement));
    assert!(
        queue
            .complete(&assignment.key, &Completion::Succeeded(json!({})))
            .await
            .unwrap()
    );
    assert_eq!(queue.occupied_resources().await.unwrap(), Some(zero));
}

async fn isolated_queue_schema(schema: &str, create: &'static str) -> String {
    let url = env::var("PIKA_QUEUE_TEST_DATABASE").unwrap();
    let pool = PgPool::connect(&url).await.unwrap();
    sqlx::query(create).execute(&pool).await.unwrap();
    pool.close().await;
    let separator = if url.contains('?') { '&' } else { '?' };
    format!("{url}{separator}options=-csearch_path%3D{schema}")
}

async fn capability_requirements_survive_requeue(first: &PgQueue, second: &PgQueue) {
    let mut required = job("capable-only", 2);
    required.project = "capabilities".into();
    required.required_capabilities = vec!["sandbox.bubblewrap".into(), "limit.memory".into()];
    assert!(first.submit(&required).await.unwrap());
    required.required_capabilities.reverse();
    assert!(!second.submit(&required).await.unwrap());
    let mut different = required.clone();
    different.required_capabilities.pop();
    assert!(matches!(
        second.submit(&different).await,
        Err(QueueError::Conflict)
    ));
    different
        .required_capabilities
        .push(different.required_capabilities[0].clone());
    assert!(matches!(
        second.submit(&different).await,
        Err(QueueError::Invalid(_))
    ));

    let mut unrestricted = job("legacy-capability-job", 1);
    unrestricted.project.clone_from(&required.project);
    assert!(first.submit(&unrestricted).await.unwrap());
    let mut legacy_worker = worker("legacy-capabilities", "worker-0", 1);
    legacy_worker.projects = &["capabilities"];
    let lease = second.claim(legacy_worker).await.unwrap().unwrap();
    assert_eq!(lease.job, unrestricted);
    assert!(
        second
            .complete(&lease.key, &Completion::Succeeded(json!({})))
            .await
            .unwrap()
    );
    assert!(second.claim(legacy_worker).await.unwrap().is_none());

    let mismatched_profiles = BTreeMap::from([
        ("isolated".into(), vec!["limit.memory".into()]),
        ("other".into(), vec!["sandbox.bubblewrap".into()]),
    ]);
    let mut device_a = worker("capable-a", "worker-0", 1);
    device_a.projects = &["capabilities"];
    device_a.profiles = &["isolated", "other"];
    device_a.profile_capabilities = &mismatched_profiles;
    assert!(first.claim(device_a).await.unwrap().is_none());

    let capabilities = BTreeMap::from([(
        "isolated".into(),
        vec![
            "sandbox.bubblewrap".into(),
            "toolchain.rust".into(),
            "limit.memory".into(),
        ],
    )]);
    device_a.profile_capabilities = &capabilities;
    device_a.profiles = &["other"];
    assert!(first.claim(device_a).await.unwrap().is_none());
    device_a.profiles = &["isolated"];
    let attempt = first.claim(device_a).await.unwrap().unwrap();
    assert_eq!(attempt.job, required);
    let scope = second.lock_live_lease(&attempt.key).await.unwrap().unwrap();
    assert_eq!(scope.required_capabilities, required.required_capabilities);
    drop(scope);
    assert_eq!(second.release_device(device_a.device).await.unwrap(), 1);
    let requeued = second.inspect(&required.id).await.unwrap().unwrap();
    assert_eq!(requeued.state, JobState::Queued);
    assert_eq!(requeued.job, required);
    assert!(second.claim(legacy_worker).await.unwrap().is_none());
    let device_b = Claim {
        device: "capable-b",
        ..device_a
    };
    let retry = second.claim(device_b).await.unwrap().unwrap();
    assert_eq!(retry.key.generation, attempt.key.generation + 1);
    assert_eq!(retry.job, required);
}

async fn blocked_jobs_preserve_attempts_and_retry_allowance(first: &PgQueue, second: &PgQueue) {
    let mut worker = worker("held-device", "worker-0", 1);
    worker.projects = &["holds"];
    for (id, max_attempts) in [("hold-a", 2), ("hold-b", 1)] {
        let mut job = job(id, max_attempts);
        job.project = "holds".into();
        assert!(first.submit(&job).await.unwrap());
    }

    let a = first.claim(worker).await.unwrap().unwrap();
    assert_eq!(a.job.id, "hold-a");
    let output = json!({"reason":"budget", "amount":12});
    let blocked = Completion::Blocked(output.clone());
    assert!(first.complete(&a.key, &blocked).await.unwrap());
    let snapshot = first.inspect("hold-a").await.unwrap().unwrap();
    assert_eq!(snapshot.state, JobState::Blocked);
    assert_eq!(snapshot.attempts[0].state, AttemptState::Blocked);
    assert_eq!(snapshot.attempts[0].output, Some(output.clone()));
    assert!(snapshot.attempts[0].finished_at_ms.is_some());
    assert!(snapshot.attempts[0].resumed_at_ms.is_none());
    assert_eq!(
        second.confirm_cleanup(&a.key).await.unwrap(),
        CleanupConfirmation::Rejected
    );
    assert!(second.lock_live_lease(&a.key).await.unwrap().is_none());
    assert!(!second.renew(&a.key, worker.ttl).await.unwrap());
    assert!(!second.complete(&a.key, &blocked).await.unwrap());
    assert!(matches!(
        second
            .complete(&a.key, &Completion::Blocked(json!({})))
            .await,
        Err(QueueError::Conflict)
    ));

    let b = second.claim(worker).await.unwrap().unwrap();
    assert_eq!(b.job.id, "hold-b");
    let null_output = Completion::Blocked(json!(null));
    assert!(second.complete(&b.key, &null_output).await.unwrap());
    assert!(first.claim(worker).await.unwrap().is_none());
    let page = first.blocked("", 1).await.unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(page[0].project, "holds");
    assert_eq!(page[0].key, a.key);
    assert_eq!(page[0].output, output);
    let page = first.blocked(&page[0].key.job, 1).await.unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(page[0].key, b.key);
    assert_eq!(page[0].output, json!(null));
    assert!(first.blocked(&page[0].key.job, 1).await.unwrap().is_empty());

    let mut wrong_worker = a.key.clone();
    wrong_worker.worker = "worker-1".into();
    assert!(!second.resume(&wrong_worker).await.unwrap());
    let mut wrong_device = a.key.clone();
    wrong_device.device = "other-device".into();
    assert!(!second.resume(&wrong_device).await.unwrap());
    let (left, right) = tokio::join!(first.resume(&a.key), second.resume(&a.key));
    assert_ne!(left.unwrap(), right.unwrap());
    assert!(!second.complete(&a.key, &blocked).await.unwrap());
    assert!(second.cancel("hold-b").await.unwrap());
    assert!(!first.resume(&b.key).await.unwrap());
    assert!(!first.complete(&b.key, &null_output).await.unwrap());
    assert!(first.blocked("", 10).await.unwrap().is_empty());
    let cancelled = first.inspect("hold-b").await.unwrap().unwrap();
    assert_eq!(cancelled.state, JobState::Cancelled);
    assert_eq!(cancelled.attempts[0].state, AttemptState::Blocked);
    assert!(cancelled.attempts[0].resumed_at_ms.is_none());

    let reattempt = first.claim(worker).await.unwrap().unwrap();
    assert_eq!(reattempt.key.generation, a.key.generation + 1);
    assert!(matches!(
        second.complete(&a.key, &blocked).await,
        Err(QueueError::Conflict)
    ));
    assert_eq!(second.release_device(worker.device).await.unwrap(), 1);
    assert_eq!(
        second.inspect("hold-a").await.unwrap().unwrap().state,
        JobState::Queued
    );
    let reattempt = first.claim(worker).await.unwrap().unwrap();
    let next_output = json!({"reason":"budget", "amount":13});
    assert!(
        first
            .complete(&reattempt.key, &Completion::Blocked(next_output.clone()))
            .await
            .unwrap()
    );
    let latest = second.blocked("", 10).await.unwrap().pop().unwrap();
    assert_eq!(latest.key, reattempt.key);
    assert_eq!(latest.output, next_output);
    assert!(!first.resume(&a.key).await.unwrap());
    assert!(first.resume(&latest.key).await.unwrap());
    worker.ttl = Duration::from_millis(80);
    let last = first.claim(worker).await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(140)).await;
    assert_eq!(second.reap_expired().await.unwrap(), 1);
    let snapshot = first.inspect("hold-a").await.unwrap().unwrap();
    assert_eq!(snapshot.state, JobState::Failed);
    assert_eq!(snapshot.attempts[0].output, Some(output));
    assert_eq!(snapshot.attempts[2].output, Some(next_output));
    assert_eq!(snapshot.attempts[3].key, last.key);
    let held = &snapshot.attempts[0];
    assert!(held.resumed_at_ms.unwrap() >= held.finished_at_ms.unwrap());
    assert!(snapshot.attempts[1].started_at_ms >= held.resumed_at_ms.unwrap());
    assert_eq!(
        second
            .events("hold-a", 0)
            .await
            .unwrap()
            .iter()
            .map(|event| (event.generation, event.kind.as_str()))
            .collect::<Vec<_>>(),
        [
            (0, "queued"),
            (1, "leased"),
            (1, "blocked"),
            (1, "queued"),
            (2, "leased"),
            (2, "expired"),
            (3, "leased"),
            (3, "blocked"),
            (3, "queued"),
            (4, "leased"),
            (4, "expired"),
            (4, "failed"),
        ]
    );
}
