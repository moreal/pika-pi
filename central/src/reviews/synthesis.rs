use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{Finding, criteria, evidence::valid_text, findings};

pub(super) const CAPABILITY: &str = "review.grounded-synthesis";
pub(super) const MAX_FINDINGS_PER_WORKER: usize = 20;
const MAX_REASON_BYTES: usize = 1200;

#[derive(Clone, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Reference {
    slot: String,
    index: usize,
}

#[derive(Serialize)]
struct Evidence {
    #[serde(flatten)]
    reference: Reference,
    finding: Finding,
}

#[derive(Clone, Copy, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum LimitationKind {
    FailedSlot,
    UnverifiedCriterion,
}

#[derive(Serialize)]
struct RequiredLimitation<'a> {
    kind: LimitationKind,
    id: &'a str,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Limitation {
    kind: LimitationKind,
    id: String,
    reason: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EvidenceGroup {
    canonical: Reference,
    evidence: Vec<Reference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disagreement_reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum GroundedAction {
    Finalize {
        #[serde(rename = "evidenceGroups")]
        evidence_groups: Vec<EvidenceGroup>,
        limitations: Vec<Limitation>,
    },
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum LegacyAction {
    Finalize { findings: Vec<Finding> },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Summary {
    evidence_groups: Vec<EvidenceGroup>,
    limitations: Vec<Limitation>,
}

#[derive(Default)]
pub(super) struct Ledger(Vec<Evidence>);

pub(super) struct Grounded<'a> {
    ledger: Ledger,
    required: Vec<RequiredLimitation<'a>>,
}

impl Ledger {
    pub(super) fn record(&mut self, slot: &str, findings: Vec<Finding>) {
        self.0.extend(
            findings
                .into_iter()
                .enumerate()
                .map(|(index, finding)| Evidence {
                    reference: Reference {
                        slot: slot.into(),
                        index,
                    },
                    finding,
                }),
        );
    }

    pub(super) fn grounded<'a>(
        self,
        failed_slots: &'a [&String],
        criteria: &'a [criteria::ResultEntry],
    ) -> Grounded<'a> {
        let required = failed_slots
            .iter()
            .map(|id| RequiredLimitation {
                kind: LimitationKind::FailedSlot,
                id,
            })
            .chain(criteria.iter().filter_map(|criterion| {
                criterion.unverified_id().map(|id| RequiredLimitation {
                    kind: LimitationKind::UnverifiedCriterion,
                    id,
                })
            }))
            .collect();
        Grounded {
            ledger: self,
            required,
        }
    }
}

impl Grounded<'_> {
    pub(super) fn add_input(&self, input: &mut Value) {
        input["groundedSynthesis"] = json!(true);
        input["synthesisEvidence"] = json!(self.ledger.0);
        input["limitationsRequired"] = json!(self.required);
    }

    pub(super) fn settle(&self, actions: &Value) -> Option<(Vec<Finding>, Summary)> {
        let [
            GroundedAction::Finalize {
                evidence_groups,
                limitations,
            },
        ] = <[GroundedAction; 1]>::deserialize(actions).ok()?;
        let mut remaining: HashMap<_, _> = self
            .ledger
            .0
            .iter()
            .map(|entry| (&entry.reference, &entry.finding))
            .collect();
        let mut findings = Vec::with_capacity(evidence_groups.len());
        for group in &evidence_groups {
            if !group.evidence.contains(&group.canonical) {
                return None;
            }
            let canonical = *remaining.get(&group.canonical)?;
            let mut differing_severity = false;
            let mut differing_message = false;
            for reference in &group.evidence {
                let finding = remaining.remove(reference)?;
                if (&finding.file, finding.line, &finding.evidence)
                    != (&canonical.file, canonical.line, &canonical.evidence)
                {
                    return None;
                }
                differing_severity |= finding.severity != canonical.severity;
                differing_message |= finding.message != canonical.message;
            }
            match group.disagreement_reason.as_deref() {
                Some(reason)
                    if (differing_severity || differing_message)
                        && valid_text(reason, MAX_REASON_BYTES) => {}
                None if !differing_severity => {}
                _ => return None,
            }
            findings.push(canonical.clone());
        }
        let mut required: HashSet<_> = self
            .required
            .iter()
            .map(|entry| (entry.kind, entry.id))
            .collect();
        if !remaining.is_empty()
            || limitations.iter().any(|entry| {
                !required.remove(&(entry.kind, entry.id.as_str()))
                    || !valid_text(&entry.reason, MAX_REASON_BYTES)
            })
            || !required.is_empty()
        {
            return None;
        }
        Some((
            findings,
            Summary {
                evidence_groups,
                limitations,
            },
        ))
    }
}

pub(super) fn legacy_findings(actions: &Value, reports: &[Value]) -> Option<Vec<Finding>> {
    let [
        LegacyAction::Finalize {
            findings: final_findings,
        },
    ] = <[LegacyAction; 1]>::deserialize(actions).ok()?;
    let expected: HashSet<_> = reports.iter().filter_map(findings).flatten().collect();
    let actual: HashSet<_> = final_findings.iter().cloned().collect();
    (actual == expected && actual.len() == final_findings.len()).then_some(final_findings)
}
