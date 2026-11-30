use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::evidence::{LineEvidence, valid_text};

#[derive(Clone, Serialize)]
pub(super) struct Criterion {
    id: String,
    criterion: String,
}

pub(super) fn valid(items: &[String]) -> bool {
    let mut seen = HashSet::new();
    items.len() <= 8
        && items
            .iter()
            .all(|item| valid_text(item.trim(), 512) && seen.insert(item.trim()))
}

pub(super) fn enumerate(items: &[String]) -> Vec<Criterion> {
    items
        .iter()
        .enumerate()
        .map(|(index, criterion)| Criterion {
            id: format!("criterion-{}", index + 1),
            criterion: criterion.trim().to_owned(),
        })
        .collect()
}

#[derive(Clone, Copy, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Passed,
    Failed,
    Unverified,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Citation {
    file: String,
    line: u32,
    excerpt: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Assessment {
    criterion_id: String,
    status: Status,
    reason: String,
    evidence: Option<Citation>,
}

#[derive(Serialize)]
struct Evidence {
    slot: String,
    #[serde(flatten)]
    citation: Citation,
}

#[derive(Serialize)]
pub(super) struct ResultEntry {
    #[serde(flatten)]
    criterion: Criterion,
    status: Status,
    reason: String,
    evidence: Vec<Evidence>,
}

impl ResultEntry {
    pub(super) fn unverified_id(&self) -> Option<&str> {
        (self.status == Status::Unverified).then_some(self.criterion.id.as_str())
    }
}

pub(super) fn settle(
    criteria: &[Criterion],
    assessments: &[(String, Value)],
    lines: Option<&dyn LineEvidence>,
) -> Vec<ResultEntry> {
    let mut votes = BTreeMap::<String, Vec<(Status, String, Evidence)>>::new();
    let mut limitations = BTreeMap::new();
    if let Some(lines) = lines {
        for (slot, entries) in assessments {
            let Some(entries) = entries
                .as_array()
                .filter(|entries| entries.len() <= criteria.len())
            else {
                continue;
            };
            let mut unique = BTreeMap::new();
            for entry in entries {
                let Some(id) = entry["criterionId"].as_str() else {
                    continue;
                };
                unique
                    .entry(id)
                    .and_modify(|previous| *previous = None)
                    .or_insert(Some(entry));
            }
            for entry in unique.into_values().flatten() {
                let Ok(Assessment {
                    criterion_id,
                    status,
                    reason,
                    evidence,
                }) = Assessment::deserialize(entry)
                else {
                    continue;
                };
                if !valid_text(&reason, 1200)
                    || !criteria
                        .iter()
                        .any(|criterion| criterion.id == criterion_id)
                {
                    continue;
                }
                if status == Status::Unverified && evidence.is_none() {
                    limitations.entry(criterion_id).or_insert(reason);
                    continue;
                }
                let Some(citation) = evidence else { continue };
                if status == Status::Unverified
                    || !valid_text(&citation.file, 1024)
                    || !valid_text(&citation.excerpt, 500)
                    || !lines.contains(&citation.file, citation.line, &citation.excerpt)
                {
                    continue;
                }
                votes.entry(criterion_id).or_default().push((
                    status,
                    reason,
                    Evidence {
                        slot: slot.clone(),
                        citation,
                    },
                ));
            }
        }
    }
    criteria
        .iter()
        .cloned()
        .map(|criterion| {
            let votes = votes.remove(&criterion.id).unwrap_or_default();
            let (status, reason) = match votes.first() {
                None => (
                    Status::Unverified,
                    limitations.remove(&criterion.id).unwrap_or_else(|| {
                        "No accepted review evidence verifies this criterion.".into()
                    }),
                ),
                Some((status, reason, _)) if votes.iter().all(|(vote, _, _)| vote == status) => {
                    (*status, reason.clone())
                }
                Some(_) => (
                    Status::Unverified,
                    "Reviewers returned conflicting assessments of this criterion.".into(),
                ),
            };
            ResultEntry {
                criterion,
                status,
                reason,
                evidence: votes.into_iter().map(|(_, _, evidence)| evidence).collect(),
            }
        })
        .collect()
}
