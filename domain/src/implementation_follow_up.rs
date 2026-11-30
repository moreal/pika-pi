use serde::{Deserialize, Serialize};

pub const MAX_OUTCOME_BYTES: usize = 2_048;
pub const MAX_ANSWERS: usize = 6;
pub const MAX_ANSWER_BYTES: usize = 768;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FinalState {
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Clarification {
    pub question: String,
    pub answer: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImplementationFollowUp {
    pub task_id: String,
    pub outcome: String,
    pub state: FinalState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    pub clarifications: Vec<Clarification>,
}

pub fn valid_commit(value: &str) -> bool {
    matches!(value.len(), 40 | 64)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        && value.bytes().any(|byte| byte != b'0')
}

impl ImplementationFollowUp {
    pub fn valid(&self) -> bool {
        self.task_id
            .strip_prefix("implementation-")
            .is_some_and(|id| {
                !id.is_empty()
                    && id.len() <= 64
                    && id
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            })
            && !self.outcome.trim().is_empty()
            && self.outcome.len() <= MAX_OUTCOME_BYTES
            && self.commit_sha.as_deref().is_none_or(valid_commit)
            && self.clarifications.len() <= MAX_ANSWERS
            && self.clarifications.iter().all(|entry| {
                [entry.question.as_str(), entry.answer.as_str()]
                    .into_iter()
                    .all(|text| !text.trim().is_empty() && text.len() <= MAX_ANSWER_BYTES)
            })
    }
}
