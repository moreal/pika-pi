use super::Outcome;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::{env, fs};

const COORDINATOR: &str = "project-operator";
const AGGREGATION: &str = "review-approvals";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Catalog {
    workflows: BTreeMap<String, Workflow>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Workflow {
    coordinator: String,
    workers: Vec<Worker>,
    concurrency: usize,
    aggregation: String,
    #[serde(default, rename = "remoteReview")]
    remote_review: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Worker {
    slot: String,
    agent: String,
}

pub(super) struct Workflows(BTreeMap<String, Plan>);

impl Workflows {
    pub(super) fn configured() -> Outcome<Self> {
        match env::var_os("PIKA_IMPLEMENTATION_SWARM_CONFIG_FILE") {
            Some(path) => Self::parse(&fs::read_to_string(path)?),
            None => Ok(Self(BTreeMap::new())),
        }
    }

    fn parse(source: &str) -> Outcome<Self> {
        let catalog: Catalog = toml::from_str(source)?;
        let plans = catalog
            .workflows
            .into_iter()
            .map(|(name, workflow)| Ok((name.clone(), Plan::validate(name, workflow)?)))
            .collect::<Outcome<_>>()?;
        Ok(Self(plans))
    }

    pub(super) fn names(&self) -> Vec<&str> {
        self.0.keys().map(String::as_str).collect()
    }

    pub(super) fn get(&self, name: &str) -> Option<&Plan> {
        self.0.get(name)
    }
}

pub(super) struct Plan {
    pub(super) name: String,
    pub(super) concurrency: usize,
    pub(super) slots: Vec<Slot>,
    pub(super) remote_review: bool,
}

pub(super) struct Slot {
    pub(super) id: String,
    pub(super) role: &'static str,
}

impl Plan {
    fn validate(name: String, workflow: Workflow) -> Outcome<Self> {
        let Workflow {
            coordinator,
            workers,
            concurrency,
            aggregation,
            remote_review,
        } = workflow;
        if !canonical_id(&name) {
            return Err("Invalid implementation swarm workflow name".into());
        }
        if coordinator != COORDINATOR || aggregation != AGGREGATION {
            return Err(
                "Implementation swarms require the project operator and review approvals".into(),
            );
        }
        if !(2..=8).contains(&workers.len()) || !(1..=workers.len()).contains(&concurrency) {
            return Err(
                "Implementation swarms require 2–8 workers and concurrency within the worker count"
                    .into(),
            );
        }
        let mut ids = BTreeSet::new();
        let mut roles = BTreeSet::new();
        let mut slots = Vec::with_capacity(workers.len());
        for worker in &workers {
            if !canonical_id(&worker.slot) || !ids.insert(&worker.slot) {
                return Err(
                    "Each implementation swarm worker requires a unique canonical slot ID".into(),
                );
            }
            let role = match worker.agent.as_str() {
                "correctness" => "correctness",
                "tests" => "tests",
                _ => return Err("Invalid implementation swarm reviewer profile".into()),
            };
            roles.insert(role);
            slots.push(Slot {
                id: worker.slot.clone(),
                role,
            });
        }
        if roles.len() != 2 {
            return Err("Implementation swarms require correctness and tests reviewers".into());
        }
        Ok(Self {
            name,
            concurrency,
            slots,
            remote_review,
        })
    }

    pub(super) fn document(&self) -> Value {
        let workers = self
            .slots
            .iter()
            .map(|slot| json!({"slot": slot.id, "agent": slot.role}))
            .collect::<Vec<_>>();
        let mut document = json!({
            "name": self.name,
            "coordinator": COORDINATOR,
            "workers": workers,
            "concurrency": self.concurrency,
            "aggregation": AGGREGATION,
        });
        if self.remote_review {
            document["remoteReview"] = json!(true);
        }
        document
    }

    pub(super) fn from_document(document: &Value) -> Outcome<Self> {
        let mut fields = document
            .as_object()
            .cloned()
            .ok_or("Invalid saved implementation swarm")?;
        let name = serde_json::from_value(
            fields
                .remove("name")
                .ok_or("Missing saved implementation swarm name")?,
        )?;
        Self::validate(name, serde_json::from_value(Value::Object(fields))?)
    }
}

fn canonical_id(id: &str) -> bool {
    fn alphanumeric(byte: u8) -> bool {
        byte.is_ascii_lowercase() || byte.is_ascii_digit()
    }

    (1..=40).contains(&id.len())
        && id.bytes().next().is_some_and(alphanumeric)
        && id.bytes().all(|byte| alphanumeric(byte) || byte == b'-')
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONFIG: &str = r#"
[workflows.review]
coordinator = "project-operator"
workers = [{slot = "correctness", agent = "correctness"}, {slot = "tests-1", agent = "tests"}, {slot = "tests-2", agent = "tests"}]
concurrency = 2
aggregation = "review-approvals"
"#;

    #[test]
    fn remote_review_opt_in_is_frozen_with_the_saved_plan() {
        let before = Workflows::parse(CONFIG).unwrap();
        let old = before.get("review").unwrap().document();
        assert!(old.get("remoteReview").is_none());
        assert!(!Plan::from_document(&old).unwrap().remote_review);
        let opted_in = Workflows::parse(&format!("{CONFIG}\nremoteReview = true")).unwrap();
        let snapshot = opted_in.get("review").unwrap().document();
        assert_eq!(snapshot["remoteReview"], true);
        assert!(Plan::from_document(&snapshot).unwrap().remote_review);
    }

    #[test]
    fn loads_trusted_roles_and_round_trips_the_saved_plan() {
        let catalog = Workflows::parse(CONFIG).unwrap();
        assert_eq!(catalog.names(), ["review"]);
        assert!(catalog.get("other").is_none());
        let plan = catalog.get("review").unwrap();
        let saved = plan.document();
        let restored = Plan::from_document(&saved).unwrap();
        assert_eq!(restored.document(), saved);
        assert_eq!(restored.concurrency, 2);
        let slots: Vec<_> = restored
            .slots
            .iter()
            .map(|slot| (slot.id.as_str(), slot.role))
            .collect();
        assert_eq!(
            slots,
            [
                ("correctness", "correctness"),
                ("tests-1", "tests"),
                ("tests-2", "tests")
            ]
        );
    }

    #[test]
    fn rejects_untrusted_roles_settings_and_duplicate_slots() {
        for (from, to) in [
            ("project-operator", "operator"),
            ("review-approvals", "anything"),
            ("workflows.review", "workflows.Review"),
            ("tests-2", "tests-1"),
            ("tests-2", "-tests-2"),
            ("agent = \"correctness\"", "agent = \"tests\""),
            ("agent = \"tests\"", "agent = \"operator\""),
            ("agent = \"tests\"", "agent = \"tests\", tools = [\"bash\"]"),
            ("concurrency = 2", "concurrency = 2\nworking_dir = \"/tmp\""),
            ("concurrency = 2", "concurrency = 0"),
            ("concurrency = 2", "concurrency = 4"),
        ] {
            assert!(
                Workflows::parse(&CONFIG.replace(from, to)).is_err(),
                "accepted {to}"
            );
        }
    }

    #[test]
    fn validates_the_persisted_plan_before_restoring_it() {
        let catalog = Workflows::parse(CONFIG).unwrap();
        let saved = catalog.get("review").unwrap().document();
        for (field, value) in [
            ("name", json!("review/../other")),
            ("coordinator", json!("other")),
            ("concurrency", json!(4)),
            (
                "workers",
                json!([{ "slot": "only", "agent": "correctness" }]),
            ),
            ("command", json!(["example"])),
        ] {
            let mut changed = saved.clone();
            changed[field] = value;
            assert!(Plan::from_document(&changed).is_err(), "accepted {field}");
        }
    }
}
