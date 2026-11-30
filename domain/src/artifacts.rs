use std::collections::HashSet;

use serde::{de, Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};

const MAX_ITEMS: usize = 8;
const MAX_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Text,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct InputArtifact {
    kind: Kind,
    name: String,
    sha256: String,
    content: String,
}

#[derive(Serialize)]
pub struct ArtifactReference<'a> {
    kind: Kind,
    name: &'a str,
    sha256: &'a str,
    bytes: usize,
}

#[derive(Clone, Default, Serialize)]
#[serde(transparent)]
pub struct InputArtifacts(Vec<InputArtifact>);

impl InputArtifacts {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn content(&self, name: &str, sha256: &str, bytes: usize) -> Option<&str> {
        self.0
            .iter()
            .find(|artifact| {
                artifact.name == name && artifact.sha256 == sha256 && artifact.content.len() == bytes
            })
            .map(|artifact| artifact.content.as_str())
    }

    pub fn manifest(&self) -> Vec<ArtifactReference<'_>> {
        self.0
            .iter()
            .map(|artifact| ArtifactReference {
                kind: artifact.kind,
                name: &artifact.name,
                sha256: &artifact.sha256,
                bytes: artifact.content.len(),
            })
            .collect()
    }
}

impl<'de> Deserialize<'de> for InputArtifacts {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let artifacts = Vec::<InputArtifact>::deserialize(deserializer)?;
        if artifacts.len() > MAX_ITEMS {
            return Err(de::Error::custom("expected at most eight task inputs"));
        }
        let mut names = HashSet::new();
        let mut bytes = 0;
        for artifact in &artifacts {
            if !valid_name(&artifact.name) || !names.insert(artifact.name.as_str()) {
                return Err(de::Error::custom("expected distinct safe task input names"));
            }
            bytes += artifact.content.len();
            if artifact.content.is_empty() || bytes > MAX_BYTES {
                return Err(de::Error::custom(
                    "expected nonempty task inputs within 64 KiB total",
                ));
            }
            if artifact.content.contains('\0') {
                return Err(de::Error::custom("task input text cannot contain NUL"));
            }
            if artifact.sha256 != format!("{:x}", Sha256::digest(artifact.content.as_bytes())) {
                return Err(de::Error::custom(
                    "task input SHA-256 does not match its content",
                ));
            }
        }
        Ok(Self(artifacts))
    }
}

fn valid_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}
