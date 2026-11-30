use std::collections::{BTreeMap, HashSet};

use pika_pi_domain::project_sandbox::SandboxResources;
use pika_pi_queue::valid_capability;
use serde::{Deserialize, Deserializer, Serialize};

use super::PROFILES;
use crate::{StartupError, check_identifier};

pub(super) const REVIEW_WORKFLOW: &str = "review";
const SOURCE_ONLY_CAPABILITY: &str = "review.snapshot-only";
const ATTEMPT_TIMEOUT_CAPABILITY: &str = "sandbox.attempt-timeout";
const ATTEMPT_RESOURCES_CAPABILITY: &str = "sandbox.attempt-resources";
const MAX_CAPABILITIES: usize = 32;

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SlotSandbox {
    #[serde(skip_serializing_if = "Option::is_none")]
    timeout_ms: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resources: Option<SandboxResources>,
}

fn resource_limits(resources: SandboxResources) -> [(Option<u64>, u64, &'static str); 3] {
    [
        (resources.cpu_percent, 6_400, "limit.cpu"),
        (resources.memory_bytes, (1 << 53) - 1, "limit.memory"),
        (resources.max_processes, 65_535, "limit.processes"),
    ]
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

impl<'de> Deserialize<'de> for SlotSandbox {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Input {
            #[serde(default, deserialize_with = "present")]
            timeout_ms: Option<u32>,
            #[serde(default, deserialize_with = "present")]
            resources: Option<SandboxResources>,
        }

        let Input {
            timeout_ms,
            resources,
        } = Input::deserialize(deserializer)?;
        if timeout_ms.is_some_and(|timeout| !(1..=3_600_000).contains(&timeout)) {
            return Err(serde::de::Error::custom(
                "timeoutMs must be an integer from 1 to 3600000",
            ));
        }
        if let Some(resources) = resources {
            let limits = resource_limits(resources);
            if limits.iter().all(|(value, _, _)| value.is_none()) {
                return Err(serde::de::Error::custom(
                    "resources must set at least one limit",
                ));
            }
            if limits
                .into_iter()
                .any(|(value, max, _)| value.is_some_and(|value| !(1..=max).contains(&value)))
            {
                return Err(serde::de::Error::custom(
                    "sandbox resource limit is out of range",
                ));
            }
        } else if timeout_ms.is_none() {
            return Err(serde::de::Error::custom(
                "sandbox must set a timeout or resource limit",
            ));
        }
        Ok(Self {
            timeout_ms,
            resources,
        })
    }
}

fn deserialize_slot_sandboxes<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<String, SlotSandbox>, D::Error> {
    let slots = BTreeMap::<String, SlotSandbox>::deserialize(deserializer)?;
    if !(1..=16).contains(&slots.len()) || slots.keys().any(|slot| !valid_slot(slot)) {
        return Err(serde::de::Error::custom(
            "expected 1–16 valid sandbox slots",
        ));
    }
    Ok(slots)
}

fn default_workflow() -> String {
    REVIEW_WORKFLOW.into()
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum PlanProtocol {
    #[default]
    Legacy,
    Named,
    NamedBrief,
    NamedBriefWithSandbox(
        #[serde(deserialize_with = "deserialize_slot_sandboxes")] BTreeMap<String, SlotSandbox>,
    ),
}

impl PlanProtocol {
    pub fn uses_briefs(&self) -> bool {
        matches!(self, Self::NamedBrief | Self::NamedBriefWithSandbox(_))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Schedule {
    #[serde(default = "default_workflow")]
    pub name: String,
    pub workers: Vec<String>,
    #[serde(default)]
    agents: BTreeMap<String, String>,
    pub concurrency: usize,
    #[serde(default)]
    pub plan_protocol: PlanProtocol,
    #[serde(
        default,
        rename = "requiredCapabilities",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub required_capabilities: Vec<String>,
    #[serde(
        default,
        rename = "resumeSession",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub resume_session: bool,
    #[serde(
        default,
        rename = "durableWaits",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub durable_waits: bool,
    #[serde(
        default,
        rename = "recordWorkerTranscripts",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub record_worker_transcripts: bool,
    #[serde(
        default,
        rename = "groundedSynthesis",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub grounded_synthesis: bool,
}

impl Default for Schedule {
    fn default() -> Self {
        Self {
            name: default_workflow(),
            workers: PROFILES.map(str::to_owned).into(),
            agents: BTreeMap::new(),
            concurrency: PROFILES.len(),
            plan_protocol: PlanProtocol::Legacy,
            required_capabilities: Vec::new(),
            resume_session: false,
            durable_waits: false,
            record_worker_transcripts: false,
            grounded_synthesis: false,
        }
    }
}

impl Schedule {
    pub fn stages(&self) -> impl Iterator<Item = &str> {
        ["plan"]
            .into_iter()
            .chain(self.workers.iter().map(String::as_str))
            .chain(["synthesis"])
    }

    pub fn agent<'a>(&'a self, slot: &'a str) -> &'a str {
        self.agents.get(slot).map_or(slot, String::as_str)
    }

    pub fn slot_timeout_ms(&self, slot: &str) -> Option<u32> {
        self.slot_sandbox(slot)
            .and_then(|sandbox| sandbox.timeout_ms)
    }

    pub fn slot_resources(&self, slot: &str) -> Option<SandboxResources> {
        self.slot_sandbox(slot)
            .and_then(|sandbox| sandbox.resources)
    }

    fn slot_sandbox(&self, slot: &str) -> Option<&SlotSandbox> {
        match &self.plan_protocol {
            PlanProtocol::NamedBriefWithSandbox(slots) => slots.get(slot),
            _ => None,
        }
    }

    pub fn uses_slots(&self) -> bool {
        self.name != REVIEW_WORKFLOW
            || !self.agents.is_empty()
            || self.workers.len() != PROFILES.len()
    }

    pub fn assignments(&self) -> Vec<Assignment<'_>> {
        self.workers
            .iter()
            .map(|slot| Assignment {
                slot,
                agent: self.agent(slot),
            })
            .collect()
    }

    pub fn job_capabilities(&self, stage: &str, profile: &str, source_only: bool) -> Vec<String> {
        let mut required = self.required_capabilities.clone();
        if source_only
            && !required
                .iter()
                .any(|capability| capability == SOURCE_ONLY_CAPABILITY)
        {
            required.push(SOURCE_ONLY_CAPABILITY.into());
        }
        if profile == "orchestrator" {
            if self.resume_session {
                required.push(super::sessions::CAPABILITY.into());
            }
            if self.durable_waits {
                required.push(super::waits::CAPABILITY.into());
            }
            if self.grounded_synthesis && stage == "synthesis" {
                required.push(super::synthesis::CAPABILITY.into());
            }
        } else if self.record_worker_transcripts && PROFILES.contains(&profile) {
            required.push(super::transcript::CAPABILITY.into());
        }
        if self.slot_timeout_ms(stage).is_some() {
            required.push(ATTEMPT_TIMEOUT_CAPABILITY.into());
        }
        if let Some(resources) = self.slot_resources(stage) {
            let added = resource_limits(resources)
                .into_iter()
                .filter_map(|(value, _, capability)| value.map(|_| capability));
            for capability in std::iter::once(ATTEMPT_RESOURCES_CAPABILITY).chain(added) {
                if !required.iter().any(|name| name == capability) {
                    required.push(capability.into());
                }
            }
        }
        required
    }

    pub fn fits_capabilities(&self, source_only: bool) -> bool {
        self.job_capabilities("synthesis", "orchestrator", source_only)
            .len()
            <= MAX_CAPABILITIES
            && self.workers.iter().all(|slot| {
                self.job_capabilities(slot, self.agent(slot), source_only)
                    .len()
                    <= MAX_CAPABILITIES
            })
    }
}

#[derive(Serialize)]
pub(super) struct Assignment<'a> {
    slot: &'a str,
    agent: &'a str,
}

#[derive(Clone)]
struct Workflow {
    schedule: Schedule,
    projects: Option<HashSet<String>>,
}

#[derive(Clone)]
pub(super) struct Catalog(BTreeMap<String, Workflow>);

impl Default for Catalog {
    fn default() -> Self {
        let workflow = Workflow {
            schedule: Schedule {
                plan_protocol: PlanProtocol::NamedBrief,
                ..Schedule::default()
            },
            projects: None,
        };
        Self(BTreeMap::from([(default_workflow(), workflow)]))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    workflows: BTreeMap<String, Definition>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Definition {
    #[serde(rename = "coordinator")]
    _coordinator: Coordinator,
    workers: Vec<Worker>,
    concurrency: usize,
    #[serde(rename = "aggregation")]
    _aggregation: Aggregation,
    projects: Option<Vec<String>>,
    #[serde(default, rename = "requiredCapabilities")]
    required_capabilities: Vec<String>,
    #[serde(default, rename = "resumeSession")]
    resume_session: bool,
    #[serde(default, rename = "durableWaits")]
    durable_waits: bool,
    #[serde(default, rename = "recordWorkerTranscripts")]
    record_worker_transcripts: bool,
    #[serde(default, rename = "groundedSynthesis")]
    grounded_synthesis: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Coordinator {
    Orchestrator,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Aggregation {
    ReviewFindings,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Worker {
    slot: String,
    agent: String,
    sandbox: Option<SlotSandbox>,
}

fn valid_slot(slot: &str) -> bool {
    (1..=40).contains(&slot.len())
        && !matches!(slot, "plan" | "synthesis")
        && slot.as_bytes()[0].is_ascii_lowercase()
        && slot
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

impl Catalog {
    pub fn parse(toml: &str) -> Result<Self, StartupError> {
        let definitions = toml::from_str::<Config>(toml)?.workflows;
        if definitions.is_empty() {
            return Err("at least one review workflow must be configured".into());
        }
        let workflows = definitions
            .into_iter()
            .map(|(name, definition)| {
                let problem = |message| format!("review workflow {name}: {message}");
                let mut slots = HashSet::new();
                if check_identifier(&name).is_err() {
                    return Err(problem("invalid workflow name"));
                }
                if !(1..=16).contains(&definition.workers.len())
                    || definition.workers.iter().any(|worker| {
                        !valid_slot(&worker.slot)
                            || !PROFILES.contains(&worker.agent.as_str())
                            || !slots.insert(&worker.slot)
                    })
                {
                    return Err(problem(
                        "expected 1–16 distinct valid slots with correctness or tests agents",
                    ));
                }
                if !(1..=definition.workers.len()).contains(&definition.concurrency) {
                    return Err(problem(
                        "concurrency must be between 1 and the worker count",
                    ));
                }
                let mut capabilities = HashSet::new();
                if definition.durable_waits && !definition.resume_session {
                    return Err(problem("durableWaits requires resumeSession"));
                }
                if definition.required_capabilities.iter().any(|capability| {
                    !valid_capability(capability)
                        || matches!(
                            capability.as_str(),
                            super::sessions::CAPABILITY
                                | super::waits::CAPABILITY
                                | super::transcript::CAPABILITY
                                | super::synthesis::CAPABILITY
                                | ATTEMPT_TIMEOUT_CAPABILITY
                                | ATTEMPT_RESOURCES_CAPABILITY
                        )
                        || !capabilities.insert(capability)
                }) {
                    return Err(problem(
                        "expected up to 32 distinct valid sandbox capabilities",
                    ));
                }
                let mut projects = None;
                if let Some(allowed) = definition.projects {
                    let mut unique = HashSet::new();
                    for project in allowed {
                        if check_identifier(&project).is_err() || !unique.insert(project) {
                            return Err(problem("projects must be distinct valid project IDs"));
                        }
                    }
                    projects = Some(unique);
                }
                let slot_sandboxes: BTreeMap<_, _> = definition
                    .workers
                    .iter()
                    .filter_map(|worker| {
                        worker.sandbox.map(|sandbox| (worker.slot.clone(), sandbox))
                    })
                    .collect();
                let plan_protocol = if slot_sandboxes.is_empty() {
                    PlanProtocol::NamedBrief
                } else {
                    PlanProtocol::NamedBriefWithSandbox(slot_sandboxes)
                };
                let schedule = Schedule {
                    name: name.clone(),
                    workers: definition
                        .workers
                        .iter()
                        .map(|worker| worker.slot.clone())
                        .collect(),
                    agents: definition
                        .workers
                        .into_iter()
                        .filter(|worker| worker.slot != worker.agent)
                        .map(|worker| (worker.slot, worker.agent))
                        .collect(),
                    concurrency: definition.concurrency,
                    plan_protocol,
                    required_capabilities: definition.required_capabilities,
                    resume_session: definition.resume_session,
                    durable_waits: definition.durable_waits,
                    record_worker_transcripts: definition.record_worker_transcripts,
                    grounded_synthesis: definition.grounded_synthesis,
                };
                if !schedule.fits_capabilities(false) {
                    return Err(problem(
                        "expected up to 32 distinct valid sandbox capabilities",
                    ));
                }
                Ok((name, Workflow { schedule, projects }))
            })
            .collect::<Result<_, String>>()?;
        Ok(Self(workflows))
    }

    pub fn schedule(&self, name: &str, project: &str) -> Option<&Schedule> {
        self.0
            .get(name)
            .filter(|workflow| workflow.allows(project))
            .map(|workflow| &workflow.schedule)
    }

    pub fn names(&self, project: &str) -> impl Iterator<Item = &str> {
        self.0
            .iter()
            .filter(move |(_, workflow)| workflow.allows(project))
            .map(|(name, _)| name.as_str())
    }
}

impl Workflow {
    fn allows(&self, project: &str) -> bool {
        self.projects
            .as_ref()
            .is_none_or(|projects| projects.contains(project))
    }
}

#[cfg(test)]
mod tests {
    use super::super::Request;
    use super::{Catalog, Schedule};

    const REVIEW: &str = r#"
[workflows.review]
coordinator = "orchestrator"
workers = [{ slot = "tests", agent = "tests" }, { slot = "correctness", agent = "correctness" }]
concurrency = 1
aggregation = "review-findings"
"#;

    #[test]
    fn reads_legacy_persisted_schedule() {
        let schedule: Schedule = serde_json::from_str(
            r#"{"workers":["tests","correctness"],"concurrency":1,"plan_protocol":"named"}"#,
        )
        .unwrap();
        assert_eq!(schedule.name, "review");
        assert!(schedule.required_capabilities.is_empty());
        assert!(!schedule.uses_slots());
        let persisted = serde_json::to_value(&schedule).unwrap();
        assert_eq!(persisted["plan_protocol"], "named");
        assert!(persisted.get("slotSandbox").is_none());
        assert_eq!(
            schedule.stages().collect::<Vec<_>>(),
            ["plan", "tests", "correctness", "synthesis"]
        );
    }

    #[test]
    fn persists_bounded_unique_sandbox_requirements() {
        let catalog = Catalog::parse(&format!(
            r#"{REVIEW}requiredCapabilities = ["isolation.strong","network.none"]"#
        ))
        .unwrap();
        let schedule = catalog.schedule("review", "project").unwrap();
        let persisted = serde_json::to_value(schedule).unwrap();
        let recovered: Schedule = serde_json::from_value(persisted).unwrap();
        assert_eq!(
            recovered.required_capabilities,
            ["isolation.strong", "network.none"]
        );
        let review: Request = serde_json::from_value(serde_json::json!({
            "id": "review-1",
            "project": "project",
            "revision": "a".repeat(40),
            "patch": "patch fixture",
            "prompt": "Review fixture",
        }))
        .unwrap();
        for (stage, profile) in [
            ("plan", "orchestrator"),
            ("tests", "tests"),
            ("correctness", "correctness"),
            ("synthesis", "orchestrator"),
        ] {
            assert_eq!(
                review
                    .job(&recovered, stage, profile, serde_json::json!({}))
                    .required_capabilities,
                recovered.required_capabilities,
            );
        }
        for requirements in [
            serde_json::json!(["network.none", "network.none"]),
            serde_json::json!(["Network.none"]),
            serde_json::json!(["a".repeat(65)]),
            serde_json::json!(
                (0..33)
                    .map(|index| format!("capability.{index}"))
                    .collect::<Vec<_>>()
            ),
        ] {
            assert!(
                Catalog::parse(&format!("{REVIEW}requiredCapabilities = {requirements}")).is_err()
            );
        }
    }

    #[test]
    fn persists_slot_timeouts_without_changing_sibling_job_requirements() {
        let config = REVIEW.replace(
            r#"slot = "tests", agent = "tests""#,
            r#"slot = "tests", agent = "tests", sandbox = { timeoutMs = 1500 }"#,
        );
        let catalog = Catalog::parse(&config).unwrap();
        let schedule = catalog.schedule("review", "project").unwrap();
        let saved = serde_json::to_value(schedule).unwrap();
        assert_eq!(
            saved["plan_protocol"],
            serde_json::json!({
                "named_brief_with_sandbox": {"tests": {"timeoutMs": 1500}}
            })
        );
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "snake_case")]
        enum PreviousPlanProtocol {
            Legacy,
            Named,
            NamedBrief,
        }
        let legacy = Catalog::parse(REVIEW).unwrap();
        let legacy = serde_json::to_value(legacy.schedule("review", "project").unwrap()).unwrap();
        assert_eq!(legacy["plan_protocol"], "named_brief");
        assert!(matches!(
            serde_json::from_value::<PreviousPlanProtocol>(legacy["plan_protocol"].clone())
                .unwrap(),
            PreviousPlanProtocol::NamedBrief
        ));
        assert!(
            serde_json::from_value::<PreviousPlanProtocol>(saved["plan_protocol"].clone()).is_err()
        );
        let mut detached = legacy;
        detached["slotSandbox"] = serde_json::json!({"tests": {"timeoutMs": 1500}});
        assert!(serde_json::from_value::<Schedule>(detached).is_err());
        let mut empty = saved.clone();
        empty["plan_protocol"] = serde_json::json!({"named_brief_with_sandbox": {}});
        assert!(serde_json::from_value::<Schedule>(empty).is_err());
        let recovered: Schedule = serde_json::from_value(saved).unwrap();
        assert!(recovered.plan_protocol.uses_briefs());
        let review: Request = serde_json::from_value(serde_json::json!({
            "id": "review-timeout",
            "project": "project",
            "revision": "a".repeat(40),
            "patch": "patch fixture",
            "prompt": "Review fixture",
        }))
        .unwrap();
        let restricted = review.job(&recovered, "tests", "tests", serde_json::json!({}));
        assert_eq!(restricted.input["sandboxTimeoutMs"], 1500);
        assert!(restricted.input.get("sandboxResources").is_none());
        assert_eq!(
            restricted.required_capabilities,
            [super::ATTEMPT_TIMEOUT_CAPABILITY]
        );
        assert_eq!(restricted.profile, "tests");
        for (stage, profile) in [
            ("plan", "orchestrator"),
            ("correctness", "correctness"),
            ("synthesis", "orchestrator"),
        ] {
            let job = review.job(&recovered, stage, profile, serde_json::json!({}));
            assert!(job.input.get("sandboxTimeoutMs").is_none());
            assert!(job.required_capabilities.is_empty());
        }
        for invalid in [
            "timeoutMs = 0",
            "timeoutMs = -1",
            "timeoutMs = 3600001",
            "timeoutMs = 1.5",
            r#"timeoutMs = "1500""#,
            r#"timeoutMs = 1500, workspace = "readonly""#,
            "",
        ] {
            assert!(Catalog::parse(&config.replace("timeoutMs = 1500", invalid)).is_err());
        }
        assert!(
            Catalog::parse(&format!(
                "{config}requiredCapabilities = [\"{}\"]",
                super::ATTEMPT_TIMEOUT_CAPABILITY,
            ))
            .is_err()
        );
        let capabilities = (0..31)
            .map(|index| format!("capability.{index}"))
            .collect::<Vec<_>>();
        let bounded = Catalog::parse(&format!(
            "{config}requiredCapabilities = {}",
            serde_json::json!(capabilities),
        ))
        .unwrap();
        let bounded = bounded.schedule("review", "project").unwrap();
        assert!(bounded.fits_capabilities(false));
        assert!(!bounded.fits_capabilities(true));
    }

    #[test]
    fn restores_slot_resource_limits_and_routes_only_the_constrained_jobs() {
        use serde_json::json;

        let config = REVIEW.replace(
            r#"slot = "tests", agent = "tests""#,
            r#"slot = "tests", agent = "tests", sandbox = { resources = { cpuPercent = 75, memoryBytes = 1048576, maxProcesses = 20 } }"#,
        );
        let catalog =
            Catalog::parse(&format!("{config}requiredCapabilities = [\"limit.cpu\"]")).unwrap();
        let schedule = catalog.schedule("review", "project").unwrap();
        let limits = json!({"cpuPercent":75,"memoryBytes":1048576,"maxProcesses":20});
        let saved = serde_json::to_value(schedule).unwrap();
        assert_eq!(
            saved["plan_protocol"],
            json!({"named_brief_with_sandbox":{"tests":{"resources":limits}}})
        );
        let recovered: Schedule = serde_json::from_value(saved).unwrap();
        let review: Request = serde_json::from_value(json!({
            "id":"review-resources", "project":"project", "revision":"a".repeat(40),
            "patch":"patch fixture", "prompt":"Review fixture",
        }))
        .unwrap();
        let job = review.job(&recovered, "tests", "tests", json!({}));
        assert_eq!(job.input["sandboxResources"], limits);
        assert!(job.input.get("sandboxTimeoutMs").is_none());
        assert_eq!(
            job.required_capabilities,
            [
                "limit.cpu",
                "sandbox.attempt-resources",
                "limit.memory",
                "limit.processes"
            ],
        );
        let sibling = review.job(&recovered, "correctness", "correctness", json!({}));
        assert!(sibling.input.get("sandboxResources").is_none());
        assert_eq!(sibling.required_capabilities, ["limit.cpu"]);

        let config = config.replace(
            "resources = { cpuPercent = 75, memoryBytes = 1048576, maxProcesses = 20 }",
            "timeoutMs = 1500, resources = { maxProcesses = 20 }",
        );
        let catalog = Catalog::parse(&config).unwrap();
        let schedule = catalog.schedule("review", "project").unwrap();
        let job = review.job(schedule, "tests", "tests", json!({}));
        assert_eq!(job.input["sandboxTimeoutMs"], 1500);
        assert_eq!(job.input["sandboxResources"], json!({"maxProcesses":20}));
        assert_eq!(
            job.required_capabilities,
            [
                "sandbox.attempt-timeout",
                "sandbox.attempt-resources",
                "limit.processes"
            ]
        );
    }

    #[test]
    fn rejects_incomplete_and_invalid_saved_slot_resource_restrictions() {
        use serde_json::json;

        for input in [
            json!({"timeoutMs":null}),
            json!({"resources":null}),
            json!({"resources":{}}),
            json!({"resources":{"cpuPercent":0}}),
            json!({"resources":{"cpuPercent":6401}}),
            json!({"resources":{"memoryBytes":9007199254740992_u64}}),
            json!({"resources":{"maxProcesses":65536}}),
            json!({"resources":{"maxProcesses":null,"cpuPercent":50}}),
            json!({"resources":{"unknown":1}}),
        ] {
            assert!(
                serde_json::from_value::<super::SlotSandbox>(input.clone()).is_err(),
                "{input}"
            );
        }
    }

    #[test]
    fn counts_capabilities_by_stage_before_admitting_source_only_reviews() {
        let capabilities: Vec<_> = (0..30).map(|index| format!("capability.{index}")).collect();
        let config = format!(
            "{REVIEW}requiredCapabilities = {}\nresumeSession = true\ngroundedSynthesis = true\nrecordWorkerTranscripts = true",
            serde_json::json!(capabilities)
        );
        let catalog = Catalog::parse(&config).unwrap();
        let schedule = catalog.schedule("review", "project").unwrap();
        assert!(schedule.fits_capabilities(false));
        assert!(!schedule.fits_capabilities(true));
        assert_eq!(
            schedule
                .job_capabilities("plan", "orchestrator", true)
                .len(),
            32
        );
        assert_eq!(schedule.job_capabilities("tests", "tests", true).len(), 32);
        assert_eq!(
            schedule
                .job_capabilities("synthesis", "orchestrator", true)
                .len(),
            33
        );

        let config = config.replace("capability.29", super::SOURCE_ONLY_CAPABILITY);
        let catalog = Catalog::parse(&config).unwrap();
        let schedule = catalog.schedule("review", "project").unwrap();
        assert!(schedule.fits_capabilities(true));
        assert_eq!(
            schedule
                .job_capabilities("synthesis", "orchestrator", true)
                .len(),
            32
        );
    }

    #[test]
    fn lists_only_allowed_workflows_and_keeps_slot_order() {
        let catalog = Catalog::parse(&format!(
            r#"{REVIEW}
[workflows.quick]
coordinator = "orchestrator"
workers = [{{ slot = "edge-cases", agent = "correctness" }}]
concurrency = 1
aggregation = "review-findings"
projects = ["allowed"]
"#
        ))
        .unwrap();
        assert_eq!(
            catalog.names("allowed").collect::<Vec<_>>(),
            ["quick", "review"]
        );
        assert_eq!(catalog.names("other").collect::<Vec<_>>(), ["review"]);
        let quick = catalog.schedule("quick", "allowed").unwrap();
        assert!(quick.uses_slots());
        assert_eq!(
            quick.stages().collect::<Vec<_>>(),
            ["plan", "edge-cases", "synthesis"]
        );
        assert_eq!(quick.agent("edge-cases"), "correctness");
    }

    #[test]
    fn rejects_invalid_workflow_boundaries() {
        for (existing, invalid) in [
            ("orchestrator", "reviewer"),
            ("review-findings", "collect"),
            ("concurrency = 1", "concurrency = 0"),
            ("concurrency = 1", "concurrency = 3"),
            ("slot = \"tests\"", "slot = \"correctness\""),
            ("slot = \"tests\"", "slot = \"plan\""),
            ("slot = \"tests\"", "slot = \"Upper\""),
            ("agent = \"tests\"", "agent = \"other\""),
        ] {
            assert!(
                Catalog::parse(&REVIEW.replace(existing, invalid)).is_err(),
                "{invalid}"
            );
        }
        for projects in [r#"["bad/ID"]"#, r#"["repeat","repeat"]"#] {
            assert!(Catalog::parse(&format!("{REVIEW}projects = {projects}")).is_err());
        }
    }
}
