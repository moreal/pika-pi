use std::collections::BTreeMap;

use pika_pi_queue::ExecutionResources;
use serde::Deserialize;
use sqlx::{Postgres, Transaction};

use crate::{StartupError, check_identifier};

const MAX_QUANTITY: i64 = (1_i64 << 53) - 1;

type Allocations = BTreeMap<String, BTreeMap<String, ExecutionResources>>;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Policy {
    pub(crate) limit: ExecutionResources,
    #[serde(default)]
    device_profiles: Allocations,
    #[serde(default)]
    project_executors: Allocations,
}

impl Policy {
    pub(crate) fn parse(config: &str) -> Result<Self, StartupError> {
        let policy: Self =
            serde_json::from_str(config).map_err(|_| "Invalid execution resource policy")?;
        if !valid(policy.limit) {
            return Err("Execution resource limits must be positive safe integers".into());
        }
        for allocations in [&policy.device_profiles, &policy.project_executors] {
            for (owner, entries) in allocations {
                if check_identifier(owner).is_err() || entries.is_empty() {
                    return Err("Invalid execution resource allocation scope".into());
                }
                for (name, cost) in entries {
                    if check_identifier(name).is_err()
                        || !valid(*cost)
                        || !fits(*cost, policy.limit)
                    {
                        return Err(
                            "Execution resource allocation must be positive and fit the envelope"
                                .into(),
                        );
                    }
                }
            }
        }
        Ok(policy)
    }

    pub(crate) fn device(&self, device: &str) -> Option<&BTreeMap<String, ExecutionResources>> {
        self.device_profiles.get(device)
    }

    pub(crate) fn executor(&self, project: &str, executor: &str) -> Option<ExecutionResources> {
        self.project_executors.get(project)?.get(executor).copied()
    }
}

fn valid(cost: ExecutionResources) -> bool {
    [cost.cpu_percent, cost.memory_bytes, cost.max_processes]
        .into_iter()
        .all(|value| (1..=MAX_QUANTITY).contains(&value))
}

pub(crate) fn fits(cost: ExecutionResources, remaining: ExecutionResources) -> bool {
    cost.cpu_percent <= remaining.cpu_percent
        && cost.memory_bytes <= remaining.memory_bytes
        && cost.max_processes <= remaining.max_processes
}

pub(crate) fn subtract(
    limit: ExecutionResources,
    reserved: ExecutionResources,
) -> ExecutionResources {
    ExecutionResources {
        cpu_percent: limit
            .cpu_percent
            .saturating_sub(reserved.cpu_percent)
            .max(0),
        memory_bytes: limit
            .memory_bytes
            .saturating_sub(reserved.memory_bytes)
            .max(0),
        max_processes: limit
            .max_processes
            .saturating_sub(reserved.max_processes)
            .max(0),
    }
}

pub(crate) async fn executor_usage(
    tx: &mut Transaction<'_, Postgres>,
) -> Result<Option<ExecutionResources>, sqlx::Error> {
    let (known, cpu_percent, memory_bytes, max_processes): (bool, i64, i64, i64) = sqlx::query_as(
        "SELECT count(*) = count(reservation.cpu_percent),
                COALESCE(sum(reservation.cpu_percent),0)::bigint,
                COALESCE(sum(reservation.memory_bytes),0)::bigint,
                COALESCE(sum(reservation.max_processes),0)::bigint
         FROM (SELECT DISTINCT project, executor_id FROM pika_implementation_tasks WHERE execution_slot) active
         LEFT JOIN pika_implementation_executor_resources reservation USING (project, executor_id)",
    ).fetch_one(&mut **tx).await?;
    Ok(known.then_some(ExecutionResources {
        cpu_percent,
        memory_bytes,
        max_processes,
    }))
}
