use std::collections::BTreeSet;
use std::net::IpAddr;

use serde::{de::Error, Deserialize, Deserializer, Serialize};
use url::Url;

use super::project_skills::valid_skill_name;

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectSandbox {
    #[serde(
        default,
        deserialize_with = "role",
        skip_serializing_if = "Option::is_none"
    )]
    operator: Option<SandboxRole>,
    #[serde(
        default,
        deserialize_with = "role",
        skip_serializing_if = "Option::is_none"
    )]
    implementation: Option<SandboxRole>,
    #[serde(
        default,
        deserialize_with = "role",
        skip_serializing_if = "Option::is_none"
    )]
    reviewer: Option<SandboxRole>,
}

impl ProjectSandbox {
    pub fn for_role(&self, role: &str) -> Option<&SandboxRole> {
        match role {
            "operator" => self.operator.as_ref(),
            "implementation" => self.implementation.as_ref(),
            "reviewer" => self.reviewer.as_ref(),
            _ => None,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.operator.is_none() && self.implementation.is_none() && self.reviewer.is_none()
    }
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub struct SandboxRole {
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<SandboxTool>>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub workspace: Option<SandboxWorkspace>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub network: Option<SandboxNetwork>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub web_origins: Option<Vec<String>>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub toolchains: Option<Vec<String>>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "SandboxResources::is_empty")]
    pub resources: SandboxResources,
}

impl SandboxRole {
    fn validate(&self) -> Result<(), &'static str> {
        if self.tools.as_ref().is_some_and(|tools| {
            tools.len() > 5 || tools.iter().collect::<BTreeSet<_>>().len() != tools.len()
        }) {
            return Err("sandbox tools must be distinct supported tools");
        }
        if self.toolchains.as_ref().is_some_and(|names| {
            names.len() > 16
                || names.iter().collect::<BTreeSet<_>>().len() != names.len()
                || !names.iter().all(|name| valid_toolchain_name(name))
        }) {
            return Err("sandbox toolchains must be up to 16 distinct names");
        }
        if let Some(origins) = &self.web_origins {
            if origins.len() > 32
                || (!origins.is_empty() && self.network == Some(SandboxNetwork::None))
            {
                return Err(
                    "sandbox webOrigins require allowlisted networking and at most 32 hosts",
                );
            }
            let mut seen = BTreeSet::new();
            for origin in origins {
                let canonical = (origin.len() <= 270)
                    .then(|| canonical_web_origin(origin))
                    .flatten()
                    .ok_or("sandbox webOrigins must be exact HTTPS DNS origins")?;
                if !seen.insert(canonical) {
                    return Err("sandbox webOrigins must be distinct");
                }
            }
        }
        if self
            .timeout_ms
            .is_some_and(|value| !(1..=86_400_000).contains(&value))
            || !self.resources.valid()
        {
            return Err("sandbox timeout or resource limits are out of range");
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SandboxTool {
    Read,
    Bash,
    Write,
    Edit,
    WebFetch,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxWorkspace {
    ReadOnly,
    Write,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SandboxNetwork {
    None,
    Allowlisted,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub struct SandboxResources {
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub cpu_percent: Option<u64>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub memory_bytes: Option<u64>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub max_processes: Option<u64>,
}

impl SandboxResources {
    fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    fn valid(self) -> bool {
        [
            (self.cpu_percent, 100_000),
            (self.memory_bytes, (1 << 53) - 1),
            (self.max_processes, 65_535),
        ]
        .into_iter()
        .all(|(value, max)| value.is_none_or(|value| (1..=max).contains(&value)))
    }
}

pub fn valid_toolchain_name(name: &str) -> bool {
    valid_skill_name(name)
        && name
            .as_bytes()
            .first()
            .is_some_and(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit())
}

pub fn canonical_web_origin(value: &str) -> Option<String> {
    let (scheme, authority) = value.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let authority = authority.strip_suffix('/').unwrap_or(authority);
    let host = if let Some((host, port)) = authority.split_once(':') {
        if !port.bytes().all(|byte| byte.is_ascii_digit()) || port.parse::<u16>().ok()? == 0 {
            return None;
        }
        host
    } else {
        authority
    };
    if host.len() > 253
        || !host.contains('.')
        || host.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
    {
        return None;
    }
    let url = Url::parse(value).ok()?;
    if url.host_str()?.parse::<IpAddr>().is_ok() {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

fn role<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<SandboxRole>, D::Error> {
    let role = SandboxRole::deserialize(deserializer)?;
    role.validate().map_err(D::Error::custom)?;
    Ok((role != SandboxRole::default()).then_some(role))
}
