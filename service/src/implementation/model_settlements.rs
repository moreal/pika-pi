use super::Outcome;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{
    Mutex,
    atomic::{AtomicU64, Ordering},
};

const MAX_RECORD_BYTES: usize = 16 * 1024;
static TEMPORARY_ID: AtomicU64 = AtomicU64::new(0);

pub(super) struct SettlementJournal {
    directory: PathBuf,
    lock: Mutex<()>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Settlement {
    pub(super) id: String,
    pub(super) project: String,
    pub(super) payload: Value,
}

impl SettlementJournal {
    pub(super) fn new(state_dir: &Path) -> Self {
        Self {
            directory: state_dir.join("model-settlements"),
            lock: Mutex::new(()),
        }
    }

    pub(super) fn record(&self, id: &str, project: &str, payload: &Value) -> Outcome<()> {
        if !valid_id(id) || !valid_project(project) || !valid_payload(payload) {
            return Err("Invalid model settlement record".into());
        }
        let record = Settlement {
            id: id.into(),
            project: project.into(),
            payload: payload.clone(),
        };
        let bytes = serde_json::to_vec(&record)?;
        if bytes.len() > MAX_RECORD_BYTES {
            return Err("Model settlement record exceeds its size limit".into());
        }

        let _lock = self
            .lock
            .lock()
            .map_err(|_| "Model settlement journal lock unavailable")?;
        match DirBuilder::new().mode(0o700).create(&self.directory) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
        let directory = self
            .open_directory()?
            .ok_or("Model settlement journal is missing")?;
        let target = self.directory.join(format!("{id}.json"));
        let (temporary, mut file) = self.temporary(id)?;
        let publish = (|| -> Outcome<()> {
            file.write_all(&bytes)?;
            file.sync_all()?;
            match fs::hard_link(&temporary, &target) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                    let existing = read_record(&target, id)?;
                    if existing.project != project || existing.payload != *payload {
                        return Err("Conflicting model settlement record".into());
                    }
                    Ok(())
                }
                Err(error) => Err(error.into()),
            }
        })();
        let _ = fs::remove_file(temporary);
        publish?;
        directory.sync_all()?;
        File::open(
            self.directory
                .parent()
                .ok_or("Missing model settlement state directory")?,
        )?
        .sync_all()?;
        Ok(())
    }

    pub(super) fn pending(&self, limit: usize) -> Outcome<Vec<Settlement>> {
        let _lock = self
            .lock
            .lock()
            .map_err(|_| "Model settlement journal lock unavailable")?;
        if limit == 0 || self.open_directory()?.is_none() {
            return Ok(Vec::new());
        }
        let mut records = Vec::new();
        for entry in fs::read_dir(&self.directory)?.flatten() {
            let name = entry.file_name();
            let Some(id) = name
                .to_str()
                .and_then(|name| name.strip_suffix(".json"))
                .filter(|id| valid_id(id))
            else {
                continue;
            };
            if let Ok(record) = read_record(&entry.path(), id) {
                records.push(record);
                if records.len() == limit {
                    break;
                }
            }
        }
        Ok(records)
    }

    pub(super) fn remove(&self, id: &str) -> Outcome<()> {
        if !valid_id(id) {
            return Err("Invalid model settlement request ID".into());
        }
        let _lock = self
            .lock
            .lock()
            .map_err(|_| "Model settlement journal lock unavailable")?;
        let Some(directory) = self.open_directory()? else {
            return Ok(());
        };
        match fs::remove_file(self.directory.join(format!("{id}.json"))) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        directory.sync_all()?;
        Ok(())
    }

    fn open_directory(&self) -> Outcome<Option<File>> {
        match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(&self.directory)
        {
            Ok(directory) if directory.metadata()?.permissions().mode() & 0o777 == 0o700 => {
                Ok(Some(directory))
            }
            Ok(_) => Err("Model settlement journal directory must be private".into()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    fn temporary(&self, id: &str) -> Outcome<(PathBuf, File)> {
        loop {
            let sequence = TEMPORARY_ID.fetch_add(1, Ordering::Relaxed);
            let path = self
                .directory
                .join(format!(".{id}.{}.{sequence}.pending", std::process::id()));
            match OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
            {
                Ok(file) => return Ok((path, file)),
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
        }
    }
}

fn read_record(path: &Path, id: &str) -> Outcome<Settlement> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.permissions().mode() & 0o077 != 0 {
        return Err("Model settlement record must be a private file".into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_RECORD_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_RECORD_BYTES {
        return Err("Model settlement record exceeds its size limit".into());
    }
    let record: Settlement =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid model settlement record")?;
    if record.id != id || !valid_project(&record.project) || !valid_payload(&record.payload) {
        return Err("Invalid model settlement record".into());
    }
    Ok(record)
}

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn valid_project(project: &str) -> bool {
    (1..=128).contains(&project.len())
        && !matches!(project, "." | "..")
        && project
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
}

fn valid_payload(payload: &Value) -> bool {
    let Some(fields) = payload.as_object() else {
        return false;
    };
    let scope = ["executorId", "localInstance", "localRequestId", "sessionId"];
    scope.iter().all(|key| payload[key].is_string())
        && fields.get("usage").is_some_and(|value| {
            value.is_null()
                || value.as_object().is_some_and(|usage| {
                    let units = ["input", "output", "cacheRead", "cacheWrite"];
                    usage.len() == units.len()
                        && units
                            .iter()
                            .all(|key| usage.get(*key).is_some_and(Value::is_u64))
                })
        })
        && fields.get("telemetry").is_none_or(|value| {
            value.as_object().is_some_and(|timing| {
                timing.iter().all(|(key, value)| match key.as_str() {
                    "startedAtMs" | "durationMs" | "firstOutputMs" | "lastOutputMs" => {
                        value.is_number()
                    }
                    "outcome" => value.is_string(),
                    _ => false,
                })
            })
        })
        && fields.keys().all(|key| {
            scope.contains(&key.as_str()) || matches!(key.as_str(), "usage" | "telemetry")
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "pika-model-settlements-{}-{}",
                std::process::id(),
                TEMPORARY_ID.fetch_add(1, Ordering::Relaxed)
            ));
            DirBuilder::new().mode(0o700).create(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const ID: &str = "73a9210e1b772851666ea805c2819721";
    const OTHER: &str = "73a9210e1b772851666ea805c2819722";
    const LINKED: &str = "73a9210e1b772851666ea805c2819723";

    fn payload() -> Value {
        json!({
            "executorId": "test-executor",
            "localInstance": "01234567890123456789012345678901",
            "localRequestId": "central-01234567890123456789012345678901",
            "sessionId": "01234567890123456789012345678901",
            "usage": {"input": 3, "output": 2, "cacheRead": 1, "cacheWrite": 0},
            "telemetry": {"startedAtMs": 10, "durationMs": 2.5, "outcome": "success", "firstOutputMs": 1.0},
        })
    }

    #[test]
    fn persists_private_records_until_idempotent_acknowledgement() {
        let fixture = Fixture::new();
        let journal = SettlementJournal::new(&fixture.0);
        assert!(journal.pending(10).unwrap().is_empty());
        journal.remove(ID).unwrap();
        assert!(!journal.directory.exists());
        journal.record(ID, "sample.repo_1", &payload()).unwrap();
        assert_eq!(
            fs::metadata(&journal.directory)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        let target = journal.directory.join(format!("{ID}.json"));
        assert_eq!(
            fs::metadata(target).unwrap().permissions().mode() & 0o777,
            0o600
        );
        drop(journal);

        let restored = SettlementJournal::new(&fixture.0);
        restored.record(ID, "sample.repo_1", &payload()).unwrap();
        let pending = restored.pending(10).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, ID);
        assert_eq!(pending[0].project, "sample.repo_1");
        assert_eq!(pending[0].payload, payload());
        restored.remove(ID).unwrap();
        restored.remove(ID).unwrap();
        assert!(restored.pending(10).unwrap().is_empty());
    }

    #[test]
    fn refuses_conflicting_replay_and_invalid_paths_or_credentials() {
        let fixture = Fixture::new();
        let journal = SettlementJournal::new(&fixture.0);
        journal.record(ID, "project", &payload()).unwrap();
        assert!(journal.record(ID, "different", &payload()).is_err());
        let mut changed = payload();
        changed["usage"] = Value::Null;
        assert!(journal.record(ID, "project", &changed).is_err());
        assert!(journal.record(OTHER, "project", &changed).is_ok());
        changed["telemetry"]["token"] = json!("secret");
        assert!(journal.record(OTHER, "project", &changed).is_err());
        assert!(journal.record(ID, "../bad", &payload()).is_err());
        assert!(
            journal
                .record(&ID.to_ascii_uppercase(), "good", &payload())
                .is_err()
        );
        assert!(journal.remove("../record").is_err());
    }

    #[test]
    fn skips_malformed_and_nonregular_files_without_consuming_the_limit() {
        let fixture = Fixture::new();
        let journal = SettlementJournal::new(&fixture.0);
        journal.record(ID, "project", &payload()).unwrap();
        let path = journal.directory.join(format!("{OTHER}.json"));
        File::create_new(&path)
            .unwrap()
            .write_all(b"not valid JSON")
            .unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let outside = fixture.0.join("outside.json");
        fs::write(
            &outside,
            json!({"id": LINKED, "project": "project", "payload": payload()}).to_string(),
        )
        .unwrap();
        fs::set_permissions(&outside, fs::Permissions::from_mode(0o600)).unwrap();
        let link = journal.directory.join(format!("{LINKED}.json"));
        std::os::unix::fs::symlink(outside, link).unwrap();
        assert!(journal.pending(0).unwrap().is_empty());
        let pending = journal.pending(1).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, ID);
        assert_eq!(journal.pending(10).unwrap().len(), 1);
        journal
            .record("aabbccddeeff00112233445566778899", "project", &payload())
            .unwrap();
        assert_eq!(journal.pending(1).unwrap().len(), 1);
        assert_eq!(journal.pending(10).unwrap().len(), 2);
    }

    #[test]
    fn concurrent_replays_leave_one_record() {
        let fixture = Fixture::new();
        let journal = SettlementJournal::new(&fixture.0);
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| journal.record(ID, "project", &payload()).unwrap());
            }
        });
        assert_eq!(journal.pending(8).unwrap().len(), 1);
        assert_eq!(fs::read_dir(&journal.directory).unwrap().count(), 1);
    }
}
