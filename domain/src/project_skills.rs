use std::collections::BTreeSet;

use serde::{de::Error, Deserialize, Deserializer, Serialize};

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectSkills {
    #[serde(
        default,
        deserialize_with = "selection",
        skip_serializing_if = "Option::is_none"
    )]
    operator: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "selection",
        skip_serializing_if = "Option::is_none"
    )]
    implementation: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "selection",
        skip_serializing_if = "Option::is_none"
    )]
    reviewer: Option<Vec<String>>,
}

impl ProjectSkills {
    pub fn for_role(&self, role: &str) -> Option<&[String]> {
        match role {
            "operator" => self.operator.as_deref(),
            "implementation" => self.implementation.as_deref(),
            "reviewer" => self.reviewer.as_deref(),
            _ => None,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.operator.is_none() && self.implementation.is_none() && self.reviewer.is_none()
    }
}

pub fn valid_skill_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        })
}

pub fn valid_selection(names: &[String]) -> bool {
    let mut distinct = BTreeSet::new();
    names.len() <= 16
        && names
            .iter()
            .all(|name| valid_skill_name(name) && distinct.insert(name))
}

fn selection<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Vec<String>>, D::Error> {
    let names = Vec::deserialize(deserializer)?;
    if !valid_selection(&names) {
        return Err(D::Error::custom("Invalid Pi role skill selection"));
    }
    Ok(Some(names))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn role_selections_bound_names_and_entry_count() {
        let mut names: Vec<_> = (0..16).map(|index| format!("skill-{index}")).collect();
        assert!(valid_selection(&names));
        names.push("one-too-many".to_owned());
        assert!(!valid_selection(&names));
        assert!(!valid_selection(&["a".repeat(65)]));
        assert!(!valid_selection(&["proof".to_owned(), "proof".to_owned()]));
        assert!(!valid_selection(&["../hidden".to_owned()]));
        assert!(valid_selection(&[]));
    }
}
