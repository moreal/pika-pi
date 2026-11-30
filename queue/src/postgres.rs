use std::{collections::BTreeMap, time::Duration};

use serde_json::Value;
use sqlx::{PgPool, Postgres, Transaction, types::Json};

use crate::{
    BlockedJob, Claim, CleanupConfirmation, Completion, Event, ExecutionResources, Job,
    JobSnapshot, Lease, LeaseKey, LockedLease, Queue, QueueError, valid_capability,
};

#[derive(Clone)]
pub struct PgQueue {
    pool: PgPool,
}

impl From<sqlx::Error> for QueueError {
    fn from(error: sqlx::Error) -> Self {
        Self::Storage(Box::new(error))
    }
}

impl PgQueue {
    pub async fn connect(url: &str) -> Result<Self, QueueError> {
        let pool = PgPool::connect(url).await?;
        let mut tx = pool.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock(24780915617490273)")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS pika_queue_migrations (version integer PRIMARY KEY)",
        )
        .execute(&mut *tx)
        .await?;
        for (version, migration) in [
            (1, include_str!("../migrations/001_lease_queue.sql")),
            (2, include_str!("../migrations/002_blocked_jobs.sql")),
            (3, include_str!("../migrations/003_attempt_cleanup.sql")),
            (4, include_str!("../migrations/004_job_capabilities.sql")),
            (5, include_str!("../migrations/005_attempt_resources.sql")),
        ] {
            let pending =
                sqlx::query("INSERT INTO pika_queue_migrations VALUES ($1) ON CONFLICT DO NOTHING")
                    .bind(version)
                    .execute(&mut *tx)
                    .await?
                    .rows_affected()
                    == 1;
            if pending {
                sqlx::raw_sql(migration).execute(&mut *tx).await?;
            }
        }
        tx.commit().await?;
        Ok(Self { pool })
    }

    async fn claim_attempt(
        &self,
        worker: Claim<'_>,
        profile_resources: Option<&BTreeMap<String, ExecutionResources>>,
    ) -> Result<Option<Lease>, QueueError> {
        let ttl = lease_millis(worker.ttl)?;
        if worker.device.is_empty() || worker.worker.is_empty() || worker.capacity < 1 {
            return Err(QueueError::Invalid(
                "claim requires a Device, a worker and positive capacity",
            ));
        }

        self.reap_expired().await?;
        let mut tx = self.pool.begin().await?;
        sqlx::query("INSERT INTO pika_queue_device_locks (id) VALUES ($1) ON CONFLICT DO NOTHING")
            .bind(worker.device)
            .execute(&mut *tx)
            .await?;
        lock_device(&mut tx, worker.device).await?;
        let available = sqlx::query_scalar::<_, bool>(
            "SELECT count(*) < $2 AND count(*) FILTER (WHERE worker = $3) = 0
             FROM pika_queue_attempts WHERE device = $1 AND state = 'leased' AND expires_at > clock_timestamp()",
        ).bind(worker.device).bind(worker.capacity).bind(worker.worker).fetch_one(&mut *tx).await?;
        if !available {
            return Ok(None);
        }

        let candidate = sqlx::query_as::<_, (String, String, String, Value, i32, i32, Vec<String>)>(
            "WITH next AS (
                 SELECT id FROM pika_queue_jobs
                 WHERE state = 'queued' AND project = ANY($1) AND profile = ANY($2)
                     AND required_capabilities <@ ARRAY(
                         SELECT jsonb_array_elements_text($3::jsonb -> profile)
                     )
                 ORDER BY submitted_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
             )
             UPDATE pika_queue_jobs AS job SET state = 'leased', generation = generation + 1
             FROM next WHERE job.id = next.id
             RETURNING job.id, project, profile, input, max_attempts, generation, required_capabilities",
        )
        .bind(worker.projects)
        .bind(worker.profiles)
        .bind(Json(worker.profile_capabilities))
        .fetch_optional(&mut *tx)
        .await?;
        let Some((id, project, profile, input, max_attempts, generation, required_capabilities)) =
            candidate
        else {
            return Ok(None);
        };
        let reservation = profile_resources.and_then(|resources| resources.get(&profile));
        sqlx::query(
            "INSERT INTO pika_queue_attempts (
                job_id, generation, device, worker, expires_at,
                reserved_cpu_percent, reserved_memory_bytes, reserved_max_processes
             )
             VALUES ($1, $2, $3, $4, clock_timestamp() + $5 * interval '1 millisecond', $6, $7, $8)",
        )
        .bind(&id)
        .bind(generation)
        .bind(worker.device)
        .bind(worker.worker)
        .bind(ttl)
        .bind(reservation.map(|resources| resources.cpu_percent))
        .bind(reservation.map(|resources| resources.memory_bytes))
        .bind(reservation.map(|resources| resources.max_processes))
        .execute(&mut *tx)
        .await?;
        event(&mut tx, &id, generation, "leased").await?;
        tx.commit().await?;
        let key = LeaseKey {
            job: id.clone(),
            generation,
            device: worker.device.into(),
            worker: worker.worker.into(),
        };
        Ok(Some(Lease {
            job: Job {
                id,
                project,
                profile,
                required_capabilities,
                input,
                max_attempts,
            },
            key,
        }))
    }
}

impl Queue for PgQueue {
    type LeaseGuard = Transaction<'static, Postgres>;

    async fn lock_live_lease(
        &self,
        key: &LeaseKey,
    ) -> Result<Option<LockedLease<Self::LeaseGuard>>, QueueError> {
        let mut tx = self.pool.begin().await?;
        let Some((generation, state)) = lock_job(&mut tx, &key.job).await? else {
            return Ok(None);
        };
        if generation != key.generation || state != "leased" {
            return Ok(None);
        }
        let scope = sqlx::query_as::<_, (String, String, Vec<String>)>(
            "SELECT job.project, job.profile, job.required_capabilities FROM pika_queue_attempts AS attempt
             JOIN pika_queue_jobs AS job ON job.id = attempt.job_id
             WHERE job.id = $1 AND attempt.generation = $2 AND attempt.device = $3
               AND attempt.worker = $4 AND attempt.state = 'leased'
               AND attempt.expires_at > clock_timestamp()",
        )
        .bind(&key.job)
        .bind(key.generation)
        .bind(&key.device)
        .bind(&key.worker)
        .fetch_optional(&mut *tx)
        .await?;
        Ok(scope.map(|(project, profile, required_capabilities)| {
            let mut lease = LockedLease::new(project, profile, tx);
            lease.required_capabilities = required_capabilities;
            lease
        }))
    }

    async fn submit(&self, job: &Job) -> Result<bool, QueueError> {
        if job.id.is_empty()
            || job.project.is_empty()
            || job.profile.is_empty()
            || job.max_attempts < 1
        {
            return Err(QueueError::Invalid(
                "job requires an ID, a project, a profile and at least one attempt",
            ));
        }
        let mut required = job.required_capabilities.clone();
        required.sort_unstable();
        if required.len() > 32
            || !required.iter().all(|name| valid_capability(name))
            || required.windows(2).any(|pair| pair[0] == pair[1])
        {
            return Err(QueueError::Invalid(
                "job requires at most 32 distinct capability names",
            ));
        }

        let mut tx = self.pool.begin().await?;
        let inserted = sqlx::query(
            "INSERT INTO pika_queue_jobs (id, project, profile, input, max_attempts, required_capabilities)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(&job.id)
        .bind(&job.project)
        .bind(&job.profile)
        .bind(&job.input)
        .bind(job.max_attempts)
        .bind(&required)
        .execute(&mut *tx)
        .await?
        .rows_affected()
            == 1;
        if inserted {
            event(&mut tx, &job.id, 0, "queued").await?;
        } else {
            let identical = sqlx::query_scalar::<_, bool>(
                "SELECT (project, profile, input, max_attempts, required_capabilities) = ($2, $3, $4, $5, $6)
                 FROM pika_queue_jobs WHERE id = $1",
            )
            .bind(&job.id)
            .bind(&job.project)
            .bind(&job.profile)
            .bind(&job.input)
            .bind(job.max_attempts)
            .bind(&required)
            .fetch_one(&mut *tx)
            .await?;
            if !identical {
                return Err(QueueError::Conflict);
            }
        }
        tx.commit().await?;
        Ok(inserted)
    }

    async fn inspect(&self, job: &str) -> Result<Option<JobSnapshot>, QueueError> {
        let snapshot = sqlx::query_scalar::<_, Json<JobSnapshot>>(
            "SELECT jsonb_build_object('job', to_jsonb(job), 'state', job.state,
                 'submitted_at_ms', (extract(epoch FROM job.submitted_at) * 1000)::bigint, 'attempts',
                 COALESCE((SELECT jsonb_agg(jsonb_build_object(
                     'key', jsonb_build_object('job', a.job_id, 'generation', a.generation,
                                               'device', a.device, 'worker', a.worker),
                     'state', a.state, 'output', a.result,
                     'started_at_ms', (extract(epoch FROM a.started_at) * 1000)::bigint,
                     'expires_at_ms', (extract(epoch FROM a.expires_at) * 1000)::bigint,
                     'finished_at_ms', (extract(epoch FROM a.finished_at) * 1000)::bigint,
                     'resumed_at_ms', (extract(epoch FROM resumed.recorded_at) * 1000)::bigint,
                     'cleanup_confirmed_at_ms', (extract(epoch FROM a.cleanup_confirmed_at) * 1000)::bigint
                 ) ORDER BY a.generation)
                 FROM pika_queue_attempts a
                 LEFT JOIN pika_queue_events resumed ON resumed.job_id = a.job_id
                     AND resumed.generation = a.generation AND resumed.kind = 'queued'
                     AND a.state = 'blocked'
                 WHERE a.job_id = job.id), '[]'))
             FROM pika_queue_jobs job WHERE job.id = $1",
        )
        .bind(job)
        .fetch_optional(&self.pool)
        .await?;
        Ok(snapshot.map(|value| value.0))
    }

    async fn claim(&self, worker: Claim<'_>) -> Result<Option<Lease>, QueueError> {
        self.claim_attempt(worker, None).await
    }

    async fn claim_with_resources(
        &self,
        worker: Claim<'_>,
        profile_resources: &BTreeMap<String, ExecutionResources>,
    ) -> Result<Option<Lease>, QueueError> {
        const MAX_RESOURCE_COMPONENT: i64 = 9_007_199_254_740_991;
        if worker.profiles.iter().any(|profile| {
            profile_resources.get(*profile).is_none_or(|resources| {
                ![
                    resources.cpu_percent,
                    resources.memory_bytes,
                    resources.max_processes,
                ]
                .into_iter()
                .all(|value| (1..=MAX_RESOURCE_COMPONENT).contains(&value))
            })
        }) {
            return Err(QueueError::Invalid(
                "weighted claims require positive safe integer resources for every profile",
            ));
        }
        self.claim_attempt(worker, Some(profile_resources)).await
    }

    async fn occupied_resources(&self) -> Result<Option<ExecutionResources>, QueueError> {
        let (cpu_percent, memory_bytes, max_processes) =
            sqlx::query_as::<_, (Option<i64>, Option<i64>, Option<i64>)>(
                "SELECT CASE WHEN count(*) = count(reserved_cpu_percent)
                             THEN COALESCE(sum(reserved_cpu_percent), 0)::bigint END,
                        CASE WHEN count(*) = count(reserved_memory_bytes)
                             THEN COALESCE(sum(reserved_memory_bytes), 0)::bigint END,
                        CASE WHEN count(*) = count(reserved_max_processes)
                             THEN COALESCE(sum(reserved_max_processes), 0)::bigint END
                 FROM pika_queue_attempts
                 WHERE state = 'leased'
                    OR (state IN ('expired', 'cancelled') AND cleanup_confirmed_at IS NULL)",
            )
            .fetch_one(&self.pool)
            .await?;
        Ok(match (cpu_percent, memory_bytes, max_processes) {
            (Some(cpu_percent), Some(memory_bytes), Some(max_processes)) => {
                Some(ExecutionResources {
                    cpu_percent,
                    memory_bytes,
                    max_processes,
                })
            }
            _ => None,
        })
    }

    async fn occupied_slots(&self) -> Result<i64, QueueError> {
        Ok(
            sqlx::query_scalar("SELECT count(*) FROM pika_queue_attempts WHERE state = 'leased'")
                .fetch_one(&self.pool)
                .await?,
        )
    }

    async fn live_occupied_slots(&self) -> Result<Option<i64>, QueueError> {
        let count = sqlx::query_scalar(
            "SELECT count(*) FROM pika_queue_attempts
             WHERE state='leased' AND expires_at > statement_timestamp()",
        )
        .fetch_one(&self.pool)
        .await?;
        Ok(Some(count))
    }

    async fn active_workers(
        &self,
        devices: &[&str],
        project: &str,
    ) -> Result<Vec<(String, String, bool)>, QueueError> {
        Ok(sqlx::query_as(
            "SELECT a.device, a.worker, j.project=$2 FROM pika_queue_attempts a
             JOIN pika_queue_jobs j ON j.id=a.job_id
             WHERE a.device = ANY($1) AND a.state = 'leased' AND a.expires_at > statement_timestamp()",
        )
        .bind(devices)
        .bind(project)
        .fetch_all(&self.pool)
        .await?)
    }

    async fn renew(&self, key: &LeaseKey, ttl: Duration) -> Result<bool, QueueError> {
        let ttl = lease_millis(ttl)?;
        let mut tx = self.pool.begin().await?;
        if !lock_device(&mut tx, &key.device).await? {
            return Ok(false);
        }
        let Some((generation, state)) = lock_job(&mut tx, &key.job).await? else {
            return Ok(false);
        };
        if generation != key.generation || state != "leased" {
            return Ok(false);
        }
        let renewed = sqlx::query(
            "UPDATE pika_queue_attempts SET expires_at = clock_timestamp() + $5 * interval '1 millisecond'
             WHERE job_id = $1 AND generation = $2 AND device = $3 AND worker = $4
               AND state = 'leased' AND expires_at > clock_timestamp()",
        ).bind(&key.job).bind(key.generation).bind(&key.device).bind(&key.worker).bind(ttl)
            .execute(&mut *tx).await?.rows_affected() == 1;
        tx.commit().await?;
        Ok(renewed)
    }

    async fn complete(&self, key: &LeaseKey, result: &Completion) -> Result<bool, QueueError> {
        let (state, output) = match result {
            Completion::Blocked(output) => ("blocked", output),
            Completion::Succeeded(output) => ("succeeded", output),
            Completion::Failed(output) => ("failed", output),
        };
        let mut tx = self.pool.begin().await?;
        let Some((generation, current)) = lock_job(&mut tx, &key.job).await? else {
            return Err(QueueError::Conflict);
        };
        if generation != key.generation {
            return Err(QueueError::Conflict);
        }
        if current != "leased" {
            let replay = sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS (SELECT 1 FROM pika_queue_attempts
                 WHERE job_id = $1 AND generation = $2 AND device = $3 AND worker = $4
                   AND state = $5 AND result = $6)",
            )
            .bind(&key.job)
            .bind(generation)
            .bind(&key.device)
            .bind(&key.worker)
            .bind(state)
            .bind(output)
            .fetch_one(&mut *tx)
            .await?;
            return if replay {
                Ok(false)
            } else {
                Err(QueueError::Conflict)
            };
        }
        let updated = sqlx::query(
            "UPDATE pika_queue_attempts SET state = $5, result = $6, finished_at = clock_timestamp()
             WHERE job_id = $1 AND generation = $2 AND device = $3 AND worker = $4
               AND state = 'leased' AND expires_at > clock_timestamp()",
        ).bind(&key.job).bind(generation).bind(&key.device).bind(&key.worker).bind(state).bind(output)
            .execute(&mut *tx).await?.rows_affected();
        if updated != 1 {
            return Err(QueueError::Conflict);
        }
        set_state(&mut tx, &key.job, state).await?;
        event(&mut tx, &key.job, generation, state).await?;
        tx.commit().await?;
        Ok(true)
    }

    async fn resume(&self, key: &LeaseKey) -> Result<bool, QueueError> {
        let mut tx = self.pool.begin().await?;
        let updated = sqlx::query(
            "UPDATE pika_queue_jobs AS job SET state = 'queued'
             FROM pika_queue_attempts AS attempt
             WHERE job.id = $1 AND job.generation = $2 AND job.state = 'blocked'
               AND attempt.job_id = job.id AND attempt.generation = job.generation
               AND attempt.device = $3 AND attempt.worker = $4 AND attempt.state = 'blocked'",
        )
        .bind(&key.job)
        .bind(key.generation)
        .bind(&key.device)
        .bind(&key.worker)
        .execute(&mut *tx)
        .await?
        .rows_affected()
            == 1;
        if updated {
            event(&mut tx, &key.job, key.generation, "queued").await?;
        }
        tx.commit().await?;
        Ok(updated)
    }

    async fn blocked(&self, after: &str, limit: i64) -> Result<Vec<BlockedJob>, QueueError> {
        if limit < 0 {
            return Err(QueueError::Invalid("blocked job limit must be nonnegative"));
        }

        let rows = sqlx::query_as::<_, (String, String, i32, String, String, Value)>(
            "SELECT job.project, job.id, job.generation, attempt.device, attempt.worker, attempt.result
             FROM pika_queue_jobs AS job
             JOIN pika_queue_attempts AS attempt
               ON attempt.job_id = job.id AND attempt.generation = job.generation
             WHERE job.state = 'blocked' AND attempt.state = 'blocked' AND job.id > $1
             ORDER BY job.id LIMIT $2",
        )
        .bind(after)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(
                |(project, job, generation, device, worker, output)| BlockedJob {
                    project,
                    key: LeaseKey {
                        job,
                        generation,
                        device,
                        worker,
                    },
                    output,
                },
            )
            .collect())
    }

    async fn cancel(&self, job: &str) -> Result<bool, QueueError> {
        let mut tx = self.pool.begin().await?;
        let Some((generation, state)) = lock_job(&mut tx, job).await? else {
            return Ok(false);
        };
        match state.as_str() {
            "leased" => finish_attempt(&mut tx, job, generation, "cancelled").await?,
            "queued" | "blocked" => {}
            _ => return Ok(false),
        }
        set_state(&mut tx, job, "cancelled").await?;
        event(&mut tx, job, generation, "cancelled").await?;
        tx.commit().await?;
        Ok(true)
    }

    async fn confirm_cleanup(&self, key: &LeaseKey) -> Result<CleanupConfirmation, QueueError> {
        let mut tx = self.pool.begin().await?;
        let state = sqlx::query_scalar::<_, String>(
            "SELECT state FROM pika_queue_attempts
             WHERE job_id = $1 AND generation = $2 AND device = $3 AND worker = $4
             FOR UPDATE",
        )
        .bind(&key.job)
        .bind(key.generation)
        .bind(&key.device)
        .bind(&key.worker)
        .fetch_optional(&mut *tx)
        .await?;
        let confirmation = match state.as_deref() {
            Some("leased") => CleanupConfirmation::Pending,
            Some("cancelled" | "expired") => {
                sqlx::query(
                    "UPDATE pika_queue_attempts SET cleanup_confirmed_at = clock_timestamp()
                     WHERE job_id = $1 AND generation = $2 AND cleanup_confirmed_at IS NULL",
                )
                .bind(&key.job)
                .bind(key.generation)
                .execute(&mut *tx)
                .await?;
                CleanupConfirmation::Confirmed
            }
            _ => CleanupConfirmation::Rejected,
        };
        tx.commit().await?;
        Ok(confirmation)
    }

    async fn reap_expired(&self) -> Result<usize, QueueError> {
        let mut tx = self.pool.begin().await?;
        let expired = sqlx::query_as::<_, (String, i32, bool)>(
            "SELECT job.id, job.generation, job.generation - job.blocked_attempts = job.max_attempts
             FROM pika_queue_attempts AS attempt JOIN pika_queue_jobs AS job
               ON job.id = attempt.job_id AND job.generation = attempt.generation
             WHERE job.state = 'leased' AND attempt.state = 'leased'
               AND attempt.expires_at <= clock_timestamp()
             ORDER BY attempt.expires_at, job.id LIMIT 256 FOR UPDATE OF job SKIP LOCKED",
        )
        .fetch_all(&mut *tx)
        .await?;
        let reaped = release(&mut tx, expired, false).await?;
        tx.commit().await?;
        Ok(reaped)
    }

    async fn release_device(&self, device: &str) -> Result<usize, QueueError> {
        let mut tx = self.pool.begin().await?;
        if !lock_device(&mut tx, device).await? {
            return Ok(0);
        }
        let active = sqlx::query_as::<_, (String, i32, bool)>(
            "SELECT job.id, job.generation, job.generation - job.blocked_attempts = job.max_attempts
             FROM pika_queue_attempts AS attempt JOIN pika_queue_jobs AS job
               ON job.id = attempt.job_id AND job.generation = attempt.generation
             WHERE job.state = 'leased' AND attempt.state = 'leased' AND attempt.device = $1
             ORDER BY job.id FOR UPDATE OF job",
        )
        .bind(device)
        .fetch_all(&mut *tx)
        .await?;
        let reaped = release(&mut tx, active, true).await?;
        tx.commit().await?;
        Ok(reaped)
    }

    async fn events(&self, job: &str, after: i64) -> Result<Vec<Event>, QueueError> {
        let rows = sqlx::query_as::<_, (i64, i32, String)>(
            "SELECT cursor, generation, kind FROM pika_queue_events
             WHERE job_id = $1 AND cursor > $2 ORDER BY cursor LIMIT 1000",
        )
        .bind(job)
        .bind(after)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(cursor, generation, kind)| Event {
                cursor,
                generation,
                kind,
            })
            .collect())
    }
}

async fn release(
    tx: &mut Transaction<'_, Postgres>,
    attempts: Vec<(String, i32, bool)>,
    force: bool,
) -> Result<usize, sqlx::Error> {
    let mut count = 0;
    for (id, generation, exhausted) in attempts {
        let updated = sqlx::query(
            "UPDATE pika_queue_attempts SET state = 'expired', finished_at = clock_timestamp()
             WHERE job_id = $1 AND generation = $2 AND state = 'leased'
               AND ($3 OR expires_at <= clock_timestamp())",
        )
        .bind(&id)
        .bind(generation)
        .bind(force)
        .execute(&mut **tx)
        .await?
        .rows_affected();
        if updated == 0 {
            continue;
        }
        count += 1;
        event(tx, &id, generation, "expired").await?;
        if exhausted {
            set_state(tx, &id, "failed").await?;
            event(tx, &id, generation, "failed").await?;
        } else {
            set_state(tx, &id, "queued").await?;
        }
    }
    Ok(count)
}

fn lease_millis(ttl: Duration) -> Result<i64, QueueError> {
    let millis = ttl.as_millis();
    if !(1..=86_400_000).contains(&millis) {
        return Err(QueueError::Invalid(
            "lease duration must be between 1 ms and 24 hours",
        ));
    }
    Ok(millis as i64)
}

async fn lock_job(
    tx: &mut Transaction<'_, Postgres>,
    job: &str,
) -> Result<Option<(i32, String)>, sqlx::Error> {
    sqlx::query_as("SELECT generation, state FROM pika_queue_jobs WHERE id = $1 FOR UPDATE")
        .bind(job)
        .fetch_optional(&mut **tx)
        .await
}

async fn lock_device(tx: &mut Transaction<'_, Postgres>, id: &str) -> Result<bool, sqlx::Error> {
    Ok(
        sqlx::query("SELECT id FROM pika_queue_device_locks WHERE id = $1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut **tx)
            .await?
            .is_some(),
    )
}

async fn set_state(
    tx: &mut Transaction<'_, Postgres>,
    job: &str,
    state: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE pika_queue_jobs
         SET state = $2, blocked_attempts = blocked_attempts + CASE WHEN $2 = 'blocked' THEN 1 ELSE 0 END
         WHERE id = $1",
    )
        .bind(job)
        .bind(state)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn finish_attempt(
    tx: &mut Transaction<'_, Postgres>,
    job: &str,
    generation: i32,
    state: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE pika_queue_attempts SET state = $3, finished_at = clock_timestamp()
         WHERE job_id = $1 AND generation = $2",
    )
    .bind(job)
    .bind(generation)
    .bind(state)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn event(
    tx: &mut Transaction<'_, Postgres>,
    job: &str,
    generation: i32,
    kind: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO pika_queue_events (job_id, generation, kind) VALUES ($1, $2, $3)")
        .bind(job)
        .bind(generation)
        .bind(kind)
        .execute(&mut **tx)
        .await?;
    Ok(())
}
