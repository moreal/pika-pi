use super::{Cancellation, Outcome, command};
use crate::implementation::MAX_IMPLEMENTATION_SPANS;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::process::Command;

const LAST_CHECK: &str = "$.implementationVerification.checks[#-1]";
const OPERATOR_CHECKPOINT_BYTES: usize = 512 * 1024;
const OPERATOR_CHECKPOINT_BASE64: usize = 4 * OPERATOR_CHECKPOINT_BYTES.div_ceil(3);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OperatorCheckpoint {
    pub session_id: String,
    pub body_base64: String,
    pub sha256: String,
}

fn lower_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(crate) fn operator_pi_id(operator_id: &str) -> String {
    let Some(hash) = operator_id
        .strip_prefix("operator-")
        .filter(|hash| lower_hex(hash, 64))
    else {
        return String::new();
    };
    format!(
        "{}-{}-{}-{}-{}",
        &hash[..8],
        &hash[8..12],
        &hash[12..16],
        &hash[16..20],
        &hash[20..32]
    )
}

impl OperatorCheckpoint {
    fn validate(&self, operator_id: &str) -> Outcome<()> {
        let invalid = || "Invalid Pi operator checkpoint";
        let expected = operator_pi_id(operator_id);
        if expected.is_empty()
            || self.session_id != expected
            || !lower_hex(&self.sha256, 64)
            || self.body_base64.len() > OPERATOR_CHECKPOINT_BASE64
        {
            return Err(invalid().into());
        }
        let body = STANDARD.decode(&self.body_base64).map_err(|_| invalid())?;
        if body.is_empty()
            || body.len() > OPERATOR_CHECKPOINT_BYTES
            || STANDARD.encode(&body) != self.body_base64
            || format!("{:x}", Sha256::digest(&body)) != self.sha256
        {
            return Err(invalid().into());
        }
        let payload: Value = serde_json::from_slice(&body).map_err(|_| invalid())?;
        let Some(entries) = payload["entries"].as_array() else {
            return Err(invalid().into());
        };
        if payload["version"] != 1
            || entries.len() < 2
            || entries[0]["type"] != "session"
            || entries[0]["id"] != expected
        {
            return Err(invalid().into());
        }
        Ok(())
    }
}

pub trait Store: Send + Sync {
    fn new_id(&self) -> Outcome<String>;
    fn instance_id(&self) -> Outcome<String>;
    fn pending_runs(&self) -> Outcome<Vec<String>>;
    fn run(&self, id: &str) -> Outcome<Option<Value>>;
    fn insert_run(&self, id: &str, run: &Value) -> Outcome<bool>;
    fn save_run(&self, id: &str, previous_phase: &str, run: &Value) -> Outcome<()>;
    fn save_verification(
        &self,
        id: &str,
        run: &Value,
        sha256: &str,
        artifact: &Value,
    ) -> Outcome<()>;
    fn verification_artifact(&self, id: &str, sha256: &str) -> Outcome<Option<Value>>;
    fn begin_implementation_attempt(
        &self,
        id: &str,
        session: &str,
        role: &str,
        slot: Option<&str>,
        at_ms: u64,
    ) -> Outcome<()>;
    fn record_implementation_tool(&self, session: &str, tool: &Value) -> Outcome<()>;
    fn finish_implementation_attempt(
        &self,
        id: &str,
        session: &str,
        run: &Value,
        succeeded: bool,
        at_ms: u64,
    ) -> Outcome<()>;
    fn operator_checkpoint(&self, _operator_id: &str) -> Outcome<Option<OperatorCheckpoint>> {
        Err("Project storage does not support Pi operator checkpoints".into())
    }
    fn finish_operator_attempt(
        &self,
        _id: &str,
        _attempt_id: &str,
        _run: &Value,
        _finished_at_ms: u64,
        _expected_previous_sha: Option<&str>,
        _checkpoint: &OperatorCheckpoint,
    ) -> Outcome<()> {
        Err("Project storage does not support Pi operator checkpoints".into())
    }
    fn receive_remote_review(&self, id: &str, review: &Value) -> Outcome<bool>;
    fn resume_budget(&self, id: &str, hold: &str) -> Outcome<bool>;
    fn cancel_run(&self, id: &str, at_ms: u64) -> Outcome<Option<Value>>;
    fn answer_run(
        &self,
        id: &str,
        question: &str,
        answer: &str,
        at_ms: u64,
    ) -> Outcome<Option<Value>>;
    fn operator_turns(&self, session_id: &str) -> Outcome<Vec<Value>>;
    fn runs(&self) -> Outcome<Vec<Value>>;
    fn run_events(&self, id: &str, after: i64) -> Outcome<Option<Value>>;
    fn issue(&self, id: &str) -> Outcome<Option<Value>>;
    fn save_issue(&self, id: &str, issue: &Value, previous: Option<&Value>) -> Outcome<bool>;
    fn issues(&self) -> Outcome<Vec<Value>>;
    fn preview(&self, id: &str, cutoff: u64) -> Outcome<Option<Value>>;
    fn previews(&self, cutoff: u64) -> Outcome<Vec<Value>>;
    fn save_preview(&self, id: &str, preview: &Value, now: u64, cutoff: u64) -> Outcome<()>;
    fn consume_preview(
        &self,
        preview: &str,
        cutoff: u64,
        issue_id: &str,
        issue: &Value,
    ) -> Outcome<bool>;

    fn load_run(&self, id: &str) -> Outcome<Value> {
        self.run(id)?
            .ok_or_else(|| format!("unknown run {id}").into())
    }
}

pub struct SqliteStore {
    database: PathBuf,
    supervisor: Option<Cancellation>,
}

impl SqliteStore {
    pub fn open(database: PathBuf) -> Outcome<Self> {
        Self::open_with(database, None)
    }

    pub fn open_for_service(database: PathBuf, worker_fence: PathBuf) -> Outcome<Self> {
        Self::open_with(database, Some(Cancellation::for_service(worker_fence)))
    }

    pub fn interrupt_abandoned_attempts(&self, at_ms: u64) -> Outcome<()> {
        self.query(&format!(
            "UPDATE implementation_attempts
             SET state='interrupted', finished_at_ms=max(started_at_ms, {at_ms})
             WHERE state='running';"
        ))?;
        Ok(())
    }

    fn open_with(database: PathBuf, supervisor: Option<Cancellation>) -> Outcome<Self> {
        let store = Self {
            database,
            supervisor,
        };
        initialize(&store)?;
        Ok(store)
    }

    fn query(&self, query: &str) -> Outcome<String> {
        let mut process = Command::new("sqlite3");
        process.args(["-batch", "-bail"]).arg(&self.database);
        let input = format!(".timeout 5000\n{query}\n");
        match &self.supervisor {
            Some(supervisor) => supervisor.command(process, input.as_bytes()),
            None => command(process, input.as_bytes()),
        }
    }

    fn changed(&self, statement: &str) -> Outcome<bool> {
        Ok(self
            .query(&format!("{statement}; SELECT changes();"))?
            .trim()
            == "1")
    }

    fn document(&self, query: &str) -> Outcome<Option<Value>> {
        let raw = self.query(query)?;
        if raw.trim().is_empty() {
            return Ok(None);
        }
        Ok(Some(serde_json::from_str(&raw)?))
    }

    fn documents(&self, query: &str) -> Outcome<Vec<Value>> {
        self.query(query)?
            .lines()
            .map(|line| Ok(serde_json::from_str(line)?))
            .collect()
    }
}

impl Store for SqliteStore {
    fn new_id(&self) -> Outcome<String> {
        Ok(self
            .query("SELECT lower(hex(randomblob(16)));")?
            .trim()
            .to_owned())
    }

    fn instance_id(&self) -> Outcome<String> {
        let identity = self.query("SELECT instance_id FROM service_metadata WHERE singleton=1;")?;
        let identity = identity.trim();
        if identity.len() != 32
            || !identity
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Err("Invalid persistent service instance ID".into());
        }
        Ok(identity.to_owned())
    }

    fn pending_runs(&self) -> Outcome<Vec<String>> {
        Ok(self.query("SELECT id FROM runs WHERE json_extract(document,'$.phase') IN ('queued','delegated','reviewed')
             AND json_extract(document,'$.remoteReview.state') IS NOT 'pending' ORDER BY rowid;")?
            .lines().map(str::to_owned).collect())
    }

    fn run(&self, id: &str) -> Outcome<Option<Value>> {
        self.document(&format!(
            "SELECT document FROM runs WHERE id={};",
            literal(id)
        ))
    }

    fn insert_run(&self, id: &str, run: &Value) -> Outcome<bool> {
        self.changed(&format!(
            "INSERT INTO runs VALUES ({},{}) ON CONFLICT(id) DO NOTHING",
            literal(id),
            literal(&run.to_string())
        ))
    }

    fn save_run(&self, id: &str, previous_phase: &str, run: &Value) -> Outcome<()> {
        if !self.changed(&format!(
            "UPDATE runs SET document={} WHERE id={} AND json_extract(document,'$.phase')={}",
            literal(&run.to_string()),
            literal(id),
            literal(previous_phase)
        ))? {
            return Err("run changed while processing phase".into());
        }
        Ok(())
    }

    fn save_verification(
        &self,
        id: &str,
        run: &Value,
        sha256: &str,
        artifact: &Value,
    ) -> Outcome<()> {
        let check = run["implementationVerification"]["checks"]
            .as_array()
            .and_then(|checks| checks.last())
            .ok_or("Missing verification attempt")?;
        if run["phase"] != "delegated"
            || run["kind"] != "implementation"
            || check["artifact"]["sha256"] != sha256
            || !matches!(
                check["status"].as_str(),
                Some("passed" | "failed" | "timed_out")
            )
        {
            return Err("Invalid verification artifact reference".into());
        }
        let attempt = [
            "id",
            "attempt",
            "startedAtMs",
            "revision",
            "resultTree",
            "patchSha256",
        ]
        .map(|key| {
            format!(
                "json_quote(json_extract(document,'{LAST_CHECK}.{key}'))={}",
                literal(&check[key].to_string())
            )
        })
        .join(" AND ");
        let id = literal(id);
        let sha256 = literal(sha256);
        let document = literal(&run.to_string());
        let artifact = literal(&artifact.to_string());
        let changes = self.query(&format!(
            "BEGIN IMMEDIATE;
             UPDATE runs SET document={document} WHERE id={id}
               AND json_extract(document,'$.kind')='implementation'
               AND json_extract(document,'$.phase')='delegated'
               AND json_extract(document,'{LAST_CHECK}.status')='running'
               AND {attempt};
             INSERT INTO verification_artifacts(run_id, sha256, document)
             SELECT {id}, {sha256}, {artifact} WHERE changes()=1;
             SELECT changes();
             COMMIT;"
        ))?;
        if changes.trim() != "1" {
            return Err("Run no longer accepts this verification result".into());
        }
        Ok(())
    }

    fn verification_artifact(&self, id: &str, sha256: &str) -> Outcome<Option<Value>> {
        self.document(&format!(
            "SELECT document FROM verification_artifacts WHERE run_id={} AND sha256={};",
            literal(id),
            literal(sha256)
        ))
    }

    fn begin_implementation_attempt(
        &self,
        id: &str,
        session: &str,
        role: &str,
        slot: Option<&str>,
        at_ms: u64,
    ) -> Outcome<()> {
        let id = literal(id);
        let session = literal(session);
        let role = literal(role);
        let slot = slot.map(literal).unwrap_or_else(|| "NULL".to_owned());
        if !self.changed(&format!(
            "INSERT INTO implementation_attempts
             (run_id, session_id, role, slot_id, started_at_ms, state, retry_of)
             SELECT id, {session}, {role}, {slot}, {at_ms}, 'running', (
                 SELECT CASE WHEN state='interrupted' THEN session_id END
                 FROM implementation_attempts
                 WHERE run_id={id} AND role={role} AND slot_id IS {slot}
                 ORDER BY rowid DESC LIMIT 1
             ) FROM runs WHERE id={id}
              AND json_extract(document,'$.kind')='implementation'
              AND json_extract(document,'$.phase')='delegated'"
        ))? {
            return Err("Run no longer accepts implementation attempts".into());
        }
        Ok(())
    }

    fn record_implementation_tool(&self, session: &str, tool: &Value) -> Outcome<()> {
        let session = literal(session);
        let tool = literal(&tool.to_string());
        self.query(&format!(
            "BEGIN IMMEDIATE;
             INSERT INTO run_events(run_id,phase)
             SELECT run_id,'delegated' FROM implementation_attempts attempt
             WHERE session_id={session} AND state='running'
               AND EXISTS (SELECT 1 FROM runs WHERE id=attempt.run_id
                           AND json_extract(document,'$.phase')='delegated');
             INSERT INTO run_event_implementation_tool(cursor,session_id,tool)
             SELECT last_insert_rowid(),{session},{tool} WHERE changes()=1;
             COMMIT;"
        ))?;
        Ok(())
    }

    fn finish_implementation_attempt(
        &self,
        id: &str,
        session: &str,
        run: &Value,
        succeeded: bool,
        at_ms: u64,
    ) -> Outcome<()> {
        let id = literal(id);
        let session = literal(session);
        let state = if succeeded { "succeeded" } else { "failed" };
        let document = literal(&run.to_string());
        let changes = self.query(&format!(
            "BEGIN IMMEDIATE;
             UPDATE implementation_attempts
             SET state='{state}', finished_at_ms=max(started_at_ms, {at_ms})
             WHERE session_id={session} AND run_id={id} AND state='running'
               AND EXISTS (SELECT 1 FROM runs WHERE id={id}
                   AND json_extract(document,'$.phase')='delegated');
             UPDATE runs SET document={document} WHERE id={id} AND changes()=1;
             SELECT changes();
             COMMIT;"
        ))?;
        if changes.trim() != "1" {
            return Err("Run no longer accepts this implementation result".into());
        }
        Ok(())
    }

    fn operator_checkpoint(&self, operator_id: &str) -> Outcome<Option<OperatorCheckpoint>> {
        if operator_pi_id(operator_id).is_empty() {
            return Err("Invalid project operator ID".into());
        }
        let document = self.document(&format!(
            "SELECT json_object('sessionId', session_id, 'bodyBase64', body_base64, 'sha256', sha256)
             FROM operator_checkpoints WHERE operator_id={};",
            literal(operator_id)
        ))?;
        let Some(document) = document else {
            return Ok(None);
        };
        let checkpoint: OperatorCheckpoint =
            serde_json::from_value(document).map_err(|_| "Invalid saved Pi operator checkpoint")?;
        checkpoint.validate(operator_id)?;
        Ok(Some(checkpoint))
    }

    fn finish_operator_attempt(
        &self,
        id: &str,
        attempt_id: &str,
        run: &Value,
        finished_at_ms: u64,
        expected_previous_sha: Option<&str>,
        checkpoint: &OperatorCheckpoint,
    ) -> Outcome<()> {
        let operator_id = run["operatorSessionId"]
            .as_str()
            .ok_or("Missing project operator ID")?;
        checkpoint.validate(operator_id)?;
        if run["id"] != id
            || run["kind"] != "implementation"
            || run["implementationBackend"] != "pi"
            || !matches!(run["phase"].as_str(), Some("delegated" | "waiting"))
            || expected_previous_sha
                .is_some_and(|sha| !lower_hex(sha, 64) || sha == checkpoint.sha256)
        {
            return Err("Invalid Pi operator result checkpoint".into());
        }
        let scope = [
            "project",
            "projectKey",
            "revision",
            "targetRef",
            "implementationModel",
        ]
        .map(|key| {
            format!(
                "json_quote(json_extract(document,'$.{key}'))={}",
                literal(&run[key].to_string())
            )
        })
        .join(" AND ");
        let id = literal(id);
        let attempt_id = literal(attempt_id);
        let operator_id = literal(operator_id);
        let session_id = literal(&checkpoint.session_id);
        let body_base64 = literal(&checkpoint.body_base64);
        let sha256 = literal(&checkpoint.sha256);
        let previous = expected_previous_sha.map_or_else(|| "NULL".to_owned(), literal);
        let document = literal(&run.to_string());
        let changes = self.query(&format!(
            "BEGIN IMMEDIATE;
             UPDATE implementation_attempts
             SET state='succeeded', finished_at_ms=max(started_at_ms, {finished_at_ms})
             WHERE session_id={attempt_id} AND run_id={id} AND state='running'
               AND role='operator' AND slot_id IS NULL
               AND EXISTS (SELECT 1 FROM runs WHERE id={id}
                   AND json_extract(document,'$.kind')='implementation'
                   AND json_extract(document,'$.phase')='delegated'
                   AND json_extract(document,'$.implementationBackend')='pi'
                   AND json_extract(document,'$.operatorSessionId')={operator_id}
                   AND {scope})
               AND (SELECT sha256 FROM operator_checkpoints WHERE operator_id={operator_id}) IS {previous};
             UPDATE runs SET document={document} WHERE id={id} AND changes()=1;
             INSERT INTO operator_checkpoints(operator_id, session_id, attempt_id, body_base64, sha256)
             SELECT {operator_id}, {session_id}, {attempt_id}, {body_base64}, {sha256} WHERE changes()=1
             ON CONFLICT(operator_id) DO UPDATE SET session_id=excluded.session_id, attempt_id=excluded.attempt_id,
                 body_base64=excluded.body_base64, sha256=excluded.sha256;
             SELECT changes();
             COMMIT;"
        ))?;
        if changes.trim() != "1" {
            return Err("Run no longer accepts this Pi operator checkpoint".into());
        }
        Ok(())
    }

    fn receive_remote_review(&self, id: &str, review: &Value) -> Outcome<bool> {
        self.changed(&format!(
            "UPDATE runs SET document=json_set(document,'$.remoteReview',json({}))
             WHERE id={} AND json_extract(document,'$.phase')='delegated'
               AND json_extract(document,'$.remoteReview.state')='pending'",
            literal(&review.to_string()),
            literal(id)
        ))
    }

    fn resume_budget(&self, id: &str, hold: &str) -> Outcome<bool> {
        self.changed(&format!(
            "UPDATE runs SET document=json_remove(json_set(document,'$.phase',
                CASE WHEN json_type(document,'$.resultDiff')='text' THEN 'delegated' ELSE 'queued' END
             ),'$.budgetHold')
             WHERE id={} AND json_extract(document,'$.phase')='waiting'
                AND json_extract(document,'$.budgetHold.id')={}",
            literal(id), literal(hold)
        ))
    }

    fn cancel_run(&self, id: &str, at_ms: u64) -> Outcome<Option<Value>> {
        let id = literal(id);
        self.document(&format!(
            "WITH cancelled_spans AS (
                SELECT json_group_array(json(span)) AS spans FROM (
                    SELECT span FROM (
                        SELECT value AS span, 0 AS source, CAST(key AS INTEGER) AS seq
                        FROM json_each((SELECT document FROM runs WHERE id={id}), '$.implementationSpans')
                        UNION ALL
                        SELECT json_object('role',role,'sessionId',session_id,'startedAtMs',started_at_ms,
                            'finishedAtMs',max(started_at_ms,{at_ms}),'state','cancelled'), 1, rowid
                        FROM implementation_attempts WHERE run_id={id} AND state='running'
                        ORDER BY source DESC, seq DESC LIMIT {MAX_IMPLEMENTATION_SPANS}
                    ) ORDER BY source, seq
                )
             )
             UPDATE runs SET document=json_remove(json_set(
                CASE WHEN json_extract(document,'$.kind')='implementation'
                    AND json_extract(document,'{LAST_CHECK}.status')='running'
                THEN json_set(document,'{LAST_CHECK}.status','interrupted')
                WHEN EXISTS (SELECT 1 FROM implementation_attempts WHERE run_id={id} AND state='running')
                THEN json_set(document,'$.implementationSpans',json((SELECT spans FROM cancelled_spans)))
                ELSE document END,
                '$.phase','cancelled','$.finishedAtMs',{at_ms}),'$.budgetHold')
             WHERE id={id} AND (
                 json_extract(document,'$.phase') IN ('queued','delegated','waiting')
                 OR (json_extract(document,'$.phase')='reviewed' AND json_extract(document,'$.kind') IS NOT 'implementation')
             ) RETURNING document;",
        ))
    }

    fn answer_run(
        &self,
        id: &str,
        question: &str,
        answer: &str,
        at_ms: u64,
    ) -> Outcome<Option<Value>> {
        self.document(&format!(
            "UPDATE runs SET document=json_remove(json_set(
                CASE WHEN json_extract(document,'$.operatorTurns[#-1].id')=json_extract(document,'$.question.id')
                  THEN json_set(document,'$.operatorTurns[#-1].answer',{answer},'$.operatorTurns[#-1].answeredAtMs',{at_ms})
                  ELSE document END,
                '$.phase','queued','$.answers',
                json_insert(COALESCE(json_extract(document,'$.answers'),'[]'),'$[#]',
                  json_set(json_extract(document,'$.question'),'$.answer',{answer},'$.answeredAtMs',{at_ms}))), '$.question')
             WHERE id={} AND json_extract(document,'$.phase')='waiting'
               AND json_extract(document,'$.question.id')={} RETURNING document;",
            literal(id), literal(question), answer = literal(answer)
        ))
    }

    fn runs(&self) -> Outcome<Vec<Value>> {
        self.documents("SELECT document FROM runs ORDER BY rowid DESC;")
    }

    fn operator_turns(&self, session_id: &str) -> Outcome<Vec<Value>> {
        let session_id = literal(session_id);
        self.documents(&format!(
            "SELECT turn FROM (
                SELECT json_patch(turns.value,json_object(
                           'taskPhase',json_extract(runs.document,'$.phase'),
                           'commitSha',CASE WHEN json_extract(runs.document,'$.phase')='completed'
                             THEN json_extract(runs.document,'$.commitSha') END
                       )) AS turn,
                       json_extract(turns.value,'$.finishedAtMs') AS finished,
                       runs.rowid AS run_order, turns.key AS turn_order
                FROM runs, json_each(runs.document,'$.operatorTurns') AS turns
                WHERE json_extract(runs.document,'$.kind')='implementation'
                    AND json_extract(runs.document,'$.operatorSessionId')={session_id}
                    AND json_type(runs.document,'$.operatorTurns')='array'
                    AND turns.type='object'
                ORDER BY finished DESC, run_order DESC, turn_order DESC LIMIT 24
             ) ORDER BY finished, run_order, turn_order;"
        ))
    }

    fn run_events(&self, id: &str, after: i64) -> Outcome<Option<Value>> {
        let id = literal(id);
        self.document(&format!(
            "SELECT json_object('phase', json_extract(runs.document,'$.phase'),
             'events', json((SELECT json_group_array(json(event)) FROM
               (SELECT CASE WHEN attempt_event.cursor IS NOT NULL THEN json_set(
                    json_object('cursor',events.cursor,'phase',phase,'commitSha',commit_sha,'error',error),
                    '$.kind','implementation_attempt','$.attempt',json_object(
                        'sessionId',attempt.session_id,'role',attempt.role,'slotId',attempt.slot_id,
                        'startedAtMs',attempt.started_at_ms,'state',attempt_event.state,
                        'finishedAtMs',attempt_event.finished_at_ms,'retryOf',attempt.retry_of))
                  ELSE json_patch(
                    json_object('cursor',events.cursor,'phase',phase,'commitSha',commit_sha,'error',error),
                    CASE WHEN verification.cursor IS NOT NULL THEN json_object(
                      'kind','verification_progress','verification',json(verification.evidence))
                    WHEN tool.cursor IS NOT NULL THEN json_object(
                      'kind','implementation_tool','sessionId',tool.session_id,'tool',json(tool.tool))
                    WHEN progress.cursor IS NOT NULL THEN json_object(
                      'kind','review_progress','resultsCompleted',results_completed,'resultsFailed',results_failed)
                    ELSE '{{}}' END) END AS event
                FROM run_events AS events
                LEFT JOIN run_event_review_progress AS progress ON progress.cursor=events.cursor
                LEFT JOIN run_event_verification_progress AS verification ON verification.cursor=events.cursor
                LEFT JOIN run_event_implementation_attempt AS attempt_event ON attempt_event.cursor=events.cursor
                LEFT JOIN run_event_implementation_tool AS tool ON tool.cursor=events.cursor
                LEFT JOIN implementation_attempts AS attempt ON attempt.session_id=attempt_event.session_id
                WHERE events.run_id={id} AND events.cursor>{after} ORDER BY events.cursor LIMIT 100))))
             FROM runs WHERE id={id};"
        ))
    }

    fn issue(&self, id: &str) -> Outcome<Option<Value>> {
        self.document(&format!(
            "SELECT document FROM issues WHERE id={};",
            literal(id)
        ))
    }

    fn save_issue(&self, id: &str, issue: &Value, previous: Option<&Value>) -> Outcome<bool> {
        let document = literal(&issue.to_string());
        let id = literal(id);
        match previous {
            Some(previous) => self.changed(&format!(
                "UPDATE issues SET document={document} WHERE id={id} AND document={}",
                literal(&previous.to_string())
            )),
            None => self.changed(&format!(
                "INSERT INTO issues VALUES ({id},{document}) ON CONFLICT(id) DO NOTHING"
            )),
        }
    }

    fn issues(&self) -> Outcome<Vec<Value>> {
        self.documents("SELECT document FROM issues ORDER BY rowid DESC;")
    }

    fn preview(&self, id: &str, cutoff: u64) -> Outcome<Option<Value>> {
        self.document(&format!(
            "SELECT document FROM issue_previews WHERE id={} AND created_at_ms>={cutoff};",
            literal(id)
        ))
    }

    fn previews(&self, cutoff: u64) -> Outcome<Vec<Value>> {
        self.documents(&format!(
            "SELECT document FROM issue_previews WHERE created_at_ms>={cutoff} ORDER BY rowid DESC;"
        ))
    }

    fn save_preview(&self, id: &str, preview: &Value, now: u64, cutoff: u64) -> Outcome<()> {
        self.query(&format!("BEGIN IMMEDIATE; DELETE FROM issue_previews WHERE created_at_ms<{cutoff}; INSERT INTO issue_previews VALUES ({},{},{now}); COMMIT;",
            literal(id), literal(&preview.to_string())))?;
        Ok(())
    }

    fn consume_preview(
        &self,
        preview: &str,
        cutoff: u64,
        issue_id: &str,
        issue: &Value,
    ) -> Outcome<bool> {
        let preview = literal(preview);
        let changes = self.query(&format!(
            "BEGIN IMMEDIATE;
             INSERT INTO issues SELECT {},{} FROM issue_previews WHERE id={preview} AND created_at_ms>={cutoff};
             SELECT changes();
             DELETE FROM issue_previews WHERE id={preview};
             COMMIT;", literal(issue_id), literal(&issue.to_string())
        ))?;
        Ok(changes.trim() == "1")
    }
}

fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

fn initialize(store: &SqliteStore) -> Outcome<()> {
    store.query(&format!(
        "BEGIN IMMEDIATE;
         CREATE TABLE IF NOT EXISTS service_metadata(
             singleton INTEGER PRIMARY KEY CHECK(singleton=1),
             instance_id TEXT NOT NULL CHECK(length(instance_id)=32 AND instance_id NOT GLOB '*[^0-9a-f]*')
         );
         INSERT INTO service_metadata(singleton, instance_id) VALUES(1, lower(hex(randomblob(16))))
             ON CONFLICT(singleton) DO NOTHING;
         CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, document TEXT NOT NULL); CREATE TABLE IF NOT EXISTS issues(id TEXT PRIMARY KEY, document TEXT NOT NULL); CREATE TABLE IF NOT EXISTS issue_previews(id TEXT PRIMARY KEY, document TEXT NOT NULL, created_at_ms INTEGER NOT NULL);
         CREATE INDEX IF NOT EXISTS implementation_operator_session
             ON runs(json_extract(document,'$.operatorSessionId'))
             WHERE json_extract(document,'$.kind')='implementation';
         CREATE TABLE IF NOT EXISTS run_events(
             cursor INTEGER PRIMARY KEY AUTOINCREMENT,
             run_id TEXT NOT NULL,
             phase TEXT NOT NULL,
             commit_sha TEXT,
             error TEXT
         );
         CREATE INDEX IF NOT EXISTS run_events_run_cursor ON run_events(run_id, cursor);
         CREATE TABLE IF NOT EXISTS run_event_review_progress(
             cursor INTEGER PRIMARY KEY REFERENCES run_events(cursor) ON DELETE CASCADE,
             results_completed INTEGER NOT NULL,
             results_failed INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS run_event_verification_progress(
             cursor INTEGER PRIMARY KEY REFERENCES run_events(cursor) ON DELETE CASCADE,
             evidence TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS verification_artifacts(
             run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
             sha256 TEXT NOT NULL CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
             document TEXT NOT NULL CHECK(json_valid(document)),
             PRIMARY KEY(run_id, sha256)
         );
         CREATE TABLE IF NOT EXISTS implementation_attempts(
             session_id TEXT PRIMARY KEY,
             run_id TEXT NOT NULL REFERENCES runs(id),
             role TEXT NOT NULL,
             slot_id TEXT,
             started_at_ms INTEGER NOT NULL,
             finished_at_ms INTEGER,
             state TEXT NOT NULL CHECK(state IN ('running','interrupted','succeeded','failed','cancelled')),
             retry_of TEXT REFERENCES implementation_attempts(session_id),
             CHECK((state='running' AND finished_at_ms IS NULL)
                 OR (state<>'running' AND finished_at_ms IS NOT NULL AND finished_at_ms>=started_at_ms))
         );
         CREATE INDEX IF NOT EXISTS implementation_attempt_scope
             ON implementation_attempts(run_id, role, slot_id);
         CREATE UNIQUE INDEX IF NOT EXISTS implementation_attempt_active_scope
             ON implementation_attempts(run_id, role, coalesce(slot_id,'')) WHERE state='running';
         CREATE TABLE IF NOT EXISTS operator_checkpoints(
             operator_id TEXT PRIMARY KEY CHECK(length(operator_id)=73
                 AND substr(operator_id,1,9)='operator-' AND substr(operator_id,10) NOT GLOB '*[^0-9a-f]*'),
             session_id TEXT NOT NULL CHECK(length(session_id)=36),
             attempt_id TEXT NOT NULL REFERENCES implementation_attempts(session_id),
             body_base64 TEXT NOT NULL CHECK(length(body_base64) BETWEEN 4 AND {OPERATOR_CHECKPOINT_BASE64}),
             sha256 TEXT NOT NULL CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*')
         );
         CREATE TABLE IF NOT EXISTS run_event_implementation_attempt(
             cursor INTEGER PRIMARY KEY REFERENCES run_events(cursor) ON DELETE CASCADE,
             session_id TEXT NOT NULL REFERENCES implementation_attempts(session_id),
             state TEXT NOT NULL,
             finished_at_ms INTEGER
         );
         CREATE TABLE IF NOT EXISTS run_event_implementation_tool(
             cursor INTEGER PRIMARY KEY REFERENCES run_events(cursor) ON DELETE CASCADE,
             session_id TEXT NOT NULL REFERENCES implementation_attempts(session_id),
             tool TEXT NOT NULL CHECK(json_valid(tool))
         );
         CREATE TRIGGER IF NOT EXISTS record_implementation_attempt_start
         AFTER INSERT ON implementation_attempts BEGIN
             INSERT INTO run_events(run_id, phase) VALUES(new.run_id, 'delegated');
             INSERT INTO run_event_implementation_attempt(cursor, session_id, state)
             VALUES(last_insert_rowid(), new.session_id, new.state);
         END;
         CREATE TRIGGER IF NOT EXISTS record_implementation_attempt_finish
         AFTER UPDATE OF state ON implementation_attempts WHEN new.state<>old.state BEGIN
             INSERT INTO run_events(run_id, phase) VALUES(new.run_id, 'delegated');
             INSERT INTO run_event_implementation_attempt(cursor, session_id, state, finished_at_ms)
             VALUES(last_insert_rowid(), new.session_id, new.state, new.finished_at_ms);
         END;
         CREATE TRIGGER IF NOT EXISTS close_implementation_attempts_before_task_end
         BEFORE UPDATE OF document ON runs
         WHEN json_extract(new.document,'$.kind')='implementation'
             AND json_extract(new.document,'$.phase') IN ('cancelled','failed','completed')
             AND json_extract(new.document,'$.phase') IS NOT json_extract(old.document,'$.phase')
         BEGIN
             UPDATE implementation_attempts
             SET state=CASE json_extract(new.document,'$.phase')
                       WHEN 'cancelled' THEN 'cancelled' ELSE 'interrupted' END,
                 finished_at_ms=max(started_at_ms, coalesce(json_extract(new.document,'$.finishedAtMs'), started_at_ms))
             WHERE run_id=new.id AND state='running';
         END;
         CREATE TRIGGER IF NOT EXISTS record_run_submission AFTER INSERT ON runs BEGIN
             INSERT INTO run_events(run_id, phase, commit_sha, error)
             VALUES(new.id, json_extract(new.document,'$.phase'), json_extract(new.document,'$.commitSha'), json_extract(new.document,'$.error'));
         END;
         DROP TRIGGER IF EXISTS record_run_phase;
         CREATE TRIGGER IF NOT EXISTS record_run_phase_or_verification AFTER UPDATE OF document ON runs
         WHEN json_extract(new.document,'$.phase') IS NOT json_extract(old.document,'$.phase')
             OR (json_extract(new.document,'$.kind')='implementation'
                 AND json_type(new.document,'{LAST_CHECK}')='object'
                 AND json_extract(new.document,'{LAST_CHECK}') IS NOT json_extract(old.document,'{LAST_CHECK}'))
         BEGIN
             INSERT INTO run_events(run_id, phase, commit_sha, error)
             VALUES(new.id, json_extract(new.document,'$.phase'), json_extract(new.document,'$.commitSha'), json_extract(new.document,'$.error'));
             INSERT INTO run_event_verification_progress(cursor, evidence)
             SELECT last_insert_rowid(), (
                 SELECT json_group_object(key, value)
                 FROM json_each(new.document,'{LAST_CHECK}')
                 WHERE key IN ('id','status','attempt','startedAtMs','durationMs','revision','resultTree','patchSha256')
             )
             WHERE json_extract(new.document,'$.kind')='implementation'
                 AND json_type(new.document,'{LAST_CHECK}')='object'
                 AND json_extract(new.document,'{LAST_CHECK}') IS NOT json_extract(old.document,'{LAST_CHECK}');
         END;
         CREATE TRIGGER IF NOT EXISTS record_run_review_progress AFTER UPDATE OF document ON runs
         WHEN json_extract(new.document,'$.kind') IS NOT 'implementation'
             AND json_extract(old.document,'$.phase')='delegated'
             AND json_extract(new.document,'$.phase')='delegated'
             AND (
                 COALESCE(json_array_length(new.document,'$.results'),0) > COALESCE(json_array_length(old.document,'$.results'),0)
                 OR COALESCE(json_array_length(new.document,'$.reviewFailures'),0) > COALESCE(json_array_length(old.document,'$.reviewFailures'),0)
             ) BEGIN
             INSERT INTO run_events(run_id, phase, commit_sha, error) VALUES(new.id, 'delegated', NULL, NULL);
             INSERT INTO run_event_review_progress(cursor, results_completed, results_failed)
             VALUES(last_insert_rowid(), COALESCE(json_array_length(new.document,'$.results'),0),
                    COALESCE(json_array_length(new.document,'$.reviewFailures'),0));
         END;
         CREATE TRIGGER IF NOT EXISTS record_run_implementation_review_progress AFTER UPDATE OF document ON runs
         WHEN json_extract(new.document,'$.kind')='implementation'
             AND json_extract(old.document,'$.phase')='delegated'
             AND json_extract(new.document,'$.phase')='delegated'
             AND COALESCE(json_array_length(new.document,'$.implementationReviews'),0)
                 > COALESCE(json_array_length(old.document,'$.implementationReviews'),0)
         BEGIN
             INSERT INTO run_events(run_id, phase, commit_sha, error) VALUES(new.id, 'delegated', NULL, NULL);
             INSERT INTO run_event_review_progress(cursor, results_completed, results_failed)
             SELECT last_insert_rowid(),
                    count(*) FILTER (WHERE json_type(value,'$.approved')='true'),
                    count(*) FILTER (WHERE json_type(value,'$.approved')='false')
             FROM json_each(new.document,'$.implementationReviews');
         END;
         INSERT INTO run_events(run_id, phase, commit_sha, error)
         SELECT id, json_extract(document,'$.phase'), json_extract(document,'$.commitSha'), json_extract(document,'$.error')
         FROM runs WHERE NOT EXISTS (SELECT 1 FROM run_events WHERE run_id = runs.id);
         COMMIT;",
    ))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn operator_key(byte: char) -> String {
        format!("operator-{}", byte.to_string().repeat(64))
    }

    fn operator_run(id: &str, operator_id: &str) -> Value {
        json!({"id":id,"kind":"implementation","phase":"delegated","implementationBackend":"pi",
            "operatorSessionId":operator_id,"project":"fixture","projectKey":"checkout","revision":"baseline",
            "targetRef":"refs/heads/main","implementationModel":"fixture-model"})
    }

    fn operator_snapshot(operator_id: &str, private: &str) -> OperatorCheckpoint {
        let session_id = operator_pi_id(operator_id);
        let bytes = json!({"version":1,"entries":[
            {"type":"session","id":session_id,"version":3,"cwd":"/work","timestamp":"2026-12-02T00:00:00Z"},
            {"type":"message","id":"entry","parentId":null,"timestamp":"2026-12-02T00:00:00Z",
             "message":{"role":"user","content":private}}
        ]})
        .to_string();
        OperatorCheckpoint {
            session_id,
            body_base64: STANDARD.encode(bytes.as_bytes()),
            sha256: format!("{:x}", Sha256::digest(bytes.as_bytes())),
        }
    }

    #[test]
    fn checkpoints_promote_with_operator_turns_and_remain_private_after_reopen() {
        let path = std::env::temp_dir().join(format!(
            "pika-pi-operator-checkpoint-store-{}.sqlite",
            std::process::id()
        ));
        let database = SqliteStore::open(path.clone()).unwrap();
        let scope = operator_key('a');
        assert_eq!(
            operator_pi_id(&scope),
            "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
        );
        let first = operator_snapshot(&scope, "Private 'first' Pi context");
        let newer = operator_snapshot(&scope, "Private next Pi context");
        let start = operator_run("first", &scope);
        assert!(database.operator_checkpoint(&scope).unwrap().is_none());
        assert!(database.insert_run("first", &start).unwrap());
        database
            .begin_implementation_attempt("first", "ask-attempt", "operator", None, 10)
            .unwrap();
        let mut waiting = start.clone();
        waiting["phase"] = json!("waiting");
        waiting["question"] =
            json!({"id":"question","question":"Which input?","reason":"Ambiguous"});
        database
            .finish_operator_attempt("first", "ask-attempt", &waiting, 20, None, &first)
            .unwrap();
        assert_eq!(database.load_run("first").unwrap(), waiting);
        assert!(
            database
                .finish_operator_attempt("first", "ask-attempt", &waiting, 21, None, &first)
                .is_err()
        );
        let events = database
            .run_events("first", 0)
            .unwrap()
            .unwrap()
            .to_string();
        assert!(events.contains("\"state\":\"succeeded\""));
        assert!(!events.contains(&first.body_base64));
        drop(database);

        let database = SqliteStore::open(path.clone()).unwrap();
        let restored = database.operator_checkpoint(&scope).unwrap().unwrap();
        assert_eq!(restored.session_id, first.session_id);
        assert_eq!(restored.sha256, first.sha256);
        assert_eq!(restored.body_base64, first.body_base64);
        assert!(
            database
                .operator_checkpoint(&operator_key('f'))
                .unwrap()
                .is_none()
        );
        assert!(database.operator_checkpoint("other").is_err());
        let start = operator_run("next", &scope);
        assert!(database.insert_run("next", &start).unwrap());
        database
            .begin_implementation_attempt("next", "next-attempt", "operator", None, 30)
            .unwrap();
        let mut next = start.clone();
        next["operatorTurns"] = json!([{"decision":{"action":"delegate"}}]);
        assert!(
            database
                .finish_operator_attempt("next", "next-attempt", &next, 40, None, &newer)
                .is_err()
        );
        assert_eq!(database.load_run("next").unwrap(), start);
        assert_eq!(
            database
                .operator_checkpoint(&scope)
                .unwrap()
                .unwrap()
                .sha256,
            first.sha256
        );
        database
            .finish_operator_attempt(
                "next",
                "next-attempt",
                &next,
                41,
                Some(&first.sha256),
                &newer,
            )
            .unwrap();
        assert_eq!(database.load_run("next").unwrap(), next);
        assert_eq!(
            database
                .operator_checkpoint(&scope)
                .unwrap()
                .unwrap()
                .sha256,
            newer.sha256
        );
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn operator_checkpoints_reject_invalid_payload_cancelled_attempt_and_scope_changes() {
        let path = std::env::temp_dir().join(format!(
            "pika-pi-operator-checkpoint-fences-{}.sqlite",
            std::process::id()
        ));
        let database = SqliteStore::open(path.clone()).unwrap();
        let scope = operator_key('c');
        let valid = operator_snapshot(&scope, "Valid private Pi context");
        let first = operator_run("operator", &scope);
        assert!(database.insert_run("operator", &first).unwrap());
        database
            .begin_implementation_attempt("operator", "operator-attempt", "operator", None, 10)
            .unwrap();
        let mut mismatched = first.clone();
        mismatched["operatorSessionId"] = json!(operator_key('d'));
        let other = operator_snapshot(
            mismatched["operatorSessionId"].as_str().unwrap(),
            "Wrong project",
        );
        assert!(
            database
                .finish_operator_attempt(
                    "operator",
                    "operator-attempt",
                    &mismatched,
                    20,
                    None,
                    &other
                )
                .is_err()
        );
        let mut invalid = operator_snapshot(&scope, "Tampered Pi context");
        invalid.sha256 = "0".repeat(64);
        assert!(
            database
                .finish_operator_attempt("operator", "operator-attempt", &first, 20, None, &invalid)
                .is_err()
        );
        database.cancel_run("operator", 21).unwrap().unwrap();
        assert!(
            database
                .finish_operator_attempt("operator", "operator-attempt", &first, 22, None, &valid)
                .is_err()
        );
        assert_eq!(database.load_run("operator").unwrap()["phase"], "cancelled");
        let second = operator_run("review", &scope);
        assert!(database.insert_run("review", &second).unwrap());
        database
            .begin_implementation_attempt("review", "review-attempt", "tests", Some("tests"), 23)
            .unwrap();
        assert!(
            database
                .finish_operator_attempt("review", "review-attempt", &second, 30, None, &valid)
                .is_err()
        );
        let mut codex = operator_run("codex", &scope);
        let forged = codex.clone();
        codex["implementationBackend"] = json!("codex");
        assert!(database.insert_run("codex", &codex).unwrap());
        database
            .begin_implementation_attempt("codex", "codex-attempt", "operator", None, 30)
            .unwrap();
        assert!(
            database
                .finish_operator_attempt("codex", "codex-attempt", &forged, 40, None, &valid)
                .is_err()
        );
        assert!(database.operator_checkpoint(&scope).unwrap().is_none());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn verification_artifacts_survive_reopen_and_require_a_live_attempt() {
        let path = std::env::temp_dir().join(format!(
            "pika-verification-artifact-store-{}.sqlite",
            std::process::id()
        ));
        let database = SqliteStore::open(path.clone()).unwrap();
        let running = json!({"kind":"implementation","phase":"delegated",
        "implementationVerification":{"checks":[{
            "id":"proof","attempt":1,"startedAtMs":9,"status":"running",
            "revision":"base","resultTree":"tree","patchSha256":"patch"
        }]}});
        for id in ["accepted", "cancelled"] {
            assert!(database.insert_run(id, &running).unwrap());
        }
        let artifact = json!({"version":1,"stdout":"Private 'proof' result"});
        let digest = crate::implementation::digest(&artifact.to_string());
        let mut finished = running.clone();
        let check = &mut finished["implementationVerification"]["checks"][0];
        check["status"] = json!("passed");
        check["durationMs"] = json!(10);
        check["artifact"] = json!({"sha256":digest});
        let mut stale = finished.clone();
        stale["implementationVerification"]["checks"][0]["attempt"] = json!(2);
        assert!(
            database
                .save_verification("accepted", &stale, &digest, &artifact)
                .is_err()
        );
        assert!(
            database
                .verification_artifact("accepted", &digest)
                .unwrap()
                .is_none()
        );
        assert_eq!(database.load_run("accepted").unwrap(), running);
        assert!(database.cancel_run("cancelled", 10).unwrap().is_some());
        assert!(
            database
                .save_verification("cancelled", &finished, &digest, &artifact)
                .is_err()
        );
        database
            .save_verification("accepted", &finished, &digest, &artifact)
            .unwrap();
        drop(database);

        let database = SqliteStore::open(path.clone()).unwrap();
        assert_eq!(
            database.verification_artifact("accepted", &digest).unwrap(),
            Some(artifact)
        );
        assert!(
            database
                .verification_artifact("cancelled", &digest)
                .unwrap()
                .is_none()
        );
        assert_eq!(database.load_run("accepted").unwrap(), finished);
        assert_eq!(
            database.load_run("cancelled").unwrap()["phase"],
            "cancelled"
        );
        let events = database.run_events("accepted", 0).unwrap().unwrap();
        assert!(!events.to_string().contains("Private"));
        drop(database);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_remote_review_releases_only_its_pending_candidate() {
        let path = std::env::temp_dir().join(format!(
            "pika-remote-review-store-{}.sqlite",
            std::process::id()
        ));
        let database = SqliteStore::open(path.clone()).unwrap();
        let candidate = json!({"kind":"implementation", "phase":"delegated",
            "revision":"saved-revision","patchSha256":"saved-digest",
            "remoteReview":{"state":"pending"}});
        let receipt =
            json!({"state":"received","id":"linked-review","phase":"partial","findings":[]});
        assert!(database.insert_run("resumable", &candidate).unwrap());
        assert!(database.insert_run("cancelled", &candidate).unwrap());
        assert!(database.pending_runs().unwrap().is_empty());
        drop(database);
        let database = SqliteStore::open(path.clone()).unwrap();
        assert!(database.pending_runs().unwrap().is_empty());
        assert!(database.cancel_run("cancelled", 100).unwrap().is_some());
        assert!(
            !database
                .receive_remote_review("cancelled", &receipt)
                .unwrap()
        );
        assert!(
            database
                .receive_remote_review("resumable", &receipt)
                .unwrap()
        );
        assert!(
            !database
                .receive_remote_review("resumable", &receipt)
                .unwrap()
        );
        assert_eq!(database.pending_runs().unwrap(), vec!["resumable"]);
        let restored = database.load_run("resumable").unwrap();
        assert_eq!(restored["remoteReview"], receipt);
        assert_eq!(restored["patchSha256"], candidate["patchSha256"]);
        assert_eq!(restored["revision"], candidate["revision"]);
        drop(database);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn operator_history_survives_reopen_and_scopes_chronological_tail() {
        let path = std::env::temp_dir().join(format!(
            "pika-operator-history-store-{}.sqlite",
            std::process::id()
        ));
        let database = SqliteStore::open(path.clone()).unwrap();
        let turn = |task: &str, time: u64| json!({"taskId":task,"finishedAtMs":time,"decision":{"action":"delegate"}});
        let mut run = json!({"kind":"implementation","phase":"queued","operatorSessionId":"one"});
        for (id, session, turns) in [
            (
                "first",
                "one",
                (1..=24).map(|time| turn("first", time)).collect::<Vec<_>>(),
            ),
            ("other", "two", vec![turn("other", 25)]),
            ("resumed", "one", vec![turn("resumed", 27)]),
        ] {
            run["operatorSessionId"] = json!(session);
            run["operatorTurns"] = json!(turns);
            assert!(database.insert_run(id, &run).unwrap());
        }
        let mut first = database.load_run("first").unwrap();
        first["operatorTurns"]
            .as_array_mut()
            .unwrap()
            .push(turn("first", 28));
        database.save_run("first", "queued", &first).unwrap();
        assert!(database.insert_run("unresumed", &json!({
            "kind":"implementation","phase":"waiting","operatorSessionId":"three",
            "question":{"id":"question-1"},
            "operatorTurns":[{"id":"question-1","finishedAtMs":1,"decision":{"action":"ask"}}],
        })).unwrap());
        assert!(
            database
                .answer_run("unresumed", "wrong", "Unrelated", 2)
                .unwrap()
                .is_none()
        );
        assert!(
            database
                .answer_run("unresumed", "question-1", "Keep it 'blue'.", 3)
                .unwrap()
                .is_some()
        );
        assert!(database.cancel_run("unresumed", 4).unwrap().is_some());
        drop(database);

        let database = SqliteStore::open(path.clone()).unwrap();
        let history = database.operator_turns("one").unwrap();
        assert_eq!(history.len(), 24);
        assert_eq!(history.first().unwrap()["finishedAtMs"], 3);
        assert_eq!(history[22]["taskId"], "resumed");
        assert_eq!(history[23]["finishedAtMs"], 28);
        assert_eq!(
            database.operator_turns("two").unwrap()[0]["taskId"],
            "other"
        );
        let answered = database.operator_turns("three").unwrap().remove(0);
        assert_eq!(answered["taskPhase"], "cancelled");
        assert_eq!(answered["answer"], "Keep it 'blue'.");
        assert_eq!(answered["answeredAtMs"], 3);
        assert!(
            database
                .operator_turns("one' OR 1=1 --")
                .unwrap()
                .is_empty()
        );
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn review_checkpoints_add_resumable_events_without_rewriting_phase_history() {
        let path = std::env::temp_dir().join(format!(
            "pika-review-progress-store-{}.sqlite",
            std::process::id()
        ));
        let database = SqliteStore::open(path.clone()).unwrap();
        let review = database.new_id().unwrap();
        database
            .insert_run(&review, &json!({"phase":"queued"}))
            .unwrap();
        let mut run = json!({"phase":"delegated"});
        database.save_run(&review, "queued", &run).unwrap();
        let original = database.run_events(&review, 0).unwrap().unwrap();
        assert_eq!(original["events"].as_array().unwrap().len(), 2);
        assert!(original["events"][1].get("kind").is_none());
        let after = original["events"][1]["cursor"].as_i64().unwrap();

        database
            .query("DROP TRIGGER record_run_review_progress; DROP TRIGGER IF EXISTS record_run_implementation_review_progress; DROP TABLE run_event_review_progress;")
            .unwrap();
        let database = SqliteStore::open(path.clone()).unwrap();
        assert_eq!(database.run_events(&review, 0).unwrap().unwrap(), original);
        run["results"] = json!([{"jobId":"correctness"}]);
        database.save_run(&review, "delegated", &run).unwrap();
        database.save_run(&review, "delegated", &run).unwrap();
        let events = database.run_events(&review, after).unwrap().unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 1);
        let checkpoint = &events["events"][0];
        let after = checkpoint["cursor"].as_i64().unwrap();
        assert_eq!(
            checkpoint,
            &json!({"cursor":after,"phase":"delegated","commitSha":null,"error":null,
            "kind":"review_progress","resultsCompleted":1,"resultsFailed":0})
        );

        let database = SqliteStore::open(path.clone()).unwrap();
        assert_eq!(database.load_run(&review).unwrap(), run);
        run["reviewFailures"] = json!([{"jobId":"tests"}]);
        database.save_run(&review, "delegated", &run).unwrap();
        run["phase"] = json!("reviewed");
        database.save_run(&review, "delegated", &run).unwrap();
        let events = database.run_events(&review, after).unwrap().unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 2);
        assert_eq!(events["events"][0]["kind"], "review_progress");
        assert_eq!(events["events"][0]["resultsCompleted"], 1);
        assert_eq!(events["events"][0]["resultsFailed"], 1);
        assert_eq!(events["events"][1]["phase"], "reviewed");
        assert!(events["events"][1].get("kind").is_none());

        let implementation = database.new_id().unwrap();
        let mut run = json!({"kind":"implementation","phase":"delegated"});
        database.insert_run(&implementation, &run).unwrap();
        run["results"] = json!([{"jobId":"correctness"}]);
        database
            .save_run(&implementation, "delegated", &run)
            .unwrap();
        let events = database.run_events(&implementation, 0).unwrap().unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 1);
        assert!(events["events"][0].get("kind").is_none());

        let after = events["events"][0]["cursor"].as_i64().unwrap();
        run["implementationReviews"] = json!([{"focus":"correctness","approved":true}]);
        database
            .save_run(&implementation, "delegated", &run)
            .unwrap();
        let events = database
            .run_events(&implementation, after)
            .unwrap()
            .unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 1);
        let progress = &events["events"][0];
        assert_eq!(progress["kind"], "review_progress");
        assert_eq!(progress["resultsCompleted"], 1);
        assert_eq!(progress["resultsFailed"], 0);
        let after = progress["cursor"].as_i64().unwrap();

        let database = SqliteStore::open(path.clone()).unwrap();
        assert_eq!(database.load_run(&implementation).unwrap(), run);
        database
            .save_run(&implementation, "delegated", &run)
            .unwrap();
        run["implementationReviews"]
            .as_array_mut()
            .unwrap()
            .push(json!({"focus":"tests","approved":false}));
        database
            .save_run(&implementation, "delegated", &run)
            .unwrap();
        let events = database
            .run_events(&implementation, after)
            .unwrap()
            .unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 1);
        let progress = &events["events"][0];
        assert_eq!(
            progress,
            &json!({"cursor":progress["cursor"],"phase":"delegated","commitSha":null,"error":null,
                    "kind":"review_progress","resultsCompleted":1,"resultsFailed":1})
        );
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn verification_attempt_events_resume_and_include_interruption_in_terminal_cancellation() {
        let path = std::env::temp_dir().join(format!(
            "pika-verification-progress-store-{}.sqlite",
            std::process::id()
        ));
        let database = SqliteStore::open(path.clone()).unwrap();
        let id = database.new_id().unwrap();
        let mut run = json!({"kind":"implementation","phase":"delegated"});
        database.insert_run(&id, &run).unwrap();
        let initial = database.run_events(&id, 0).unwrap().unwrap();
        let cursor = initial["events"][0]["cursor"].as_i64().unwrap();
        database.query(
            "DROP TRIGGER IF EXISTS record_run_phase_or_verification;
             DROP TABLE IF EXISTS run_event_verification_progress;
             CREATE TRIGGER IF NOT EXISTS record_run_phase AFTER UPDATE OF document ON runs
             WHEN json_extract(new.document,'$.phase') IS NOT json_extract(old.document,'$.phase') BEGIN
                 INSERT INTO run_events(run_id, phase, commit_sha, error)
                 VALUES(new.id, json_extract(new.document,'$.phase'), json_extract(new.document,'$.commitSha'), json_extract(new.document,'$.error'));
             END;",
        ).unwrap();
        let database = SqliteStore::open(path.clone()).unwrap();
        assert_eq!(database.run_events(&id, 0).unwrap().unwrap(), initial);

        let first_attempt = json!({"id":"style","status":"running","attempt":1,"startedAtMs":20,
            "revision":"base","resultTree":"candidate","patchSha256":"patch"});
        run["implementationVerification"] = json!({"checks":[first_attempt.clone()]});
        run["implementationVerification"]["checks"][0]["output"] = json!("untrusted check output");
        database.save_run(&id, "delegated", &run).unwrap();
        database.save_run(&id, "delegated", &run).unwrap();
        let events = database.run_events(&id, cursor).unwrap().unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 1);
        let progress = &events["events"][0];
        assert_eq!(progress["kind"], "verification_progress");
        assert_eq!(progress["verification"], first_attempt);
        let cursor = progress["cursor"].as_i64().unwrap();

        run["implementationVerification"]["checks"][0]["status"] = json!("interrupted");
        database.save_run(&id, "delegated", &run).unwrap();
        let next_attempt = json!({"id":"style","status":"running","attempt":2,"startedAtMs":40,
            "revision":"base","resultTree":"candidate","patchSha256":"patch"});
        run["implementationVerification"]["checks"]
            .as_array_mut()
            .unwrap()
            .push(next_attempt.clone());
        database.save_run(&id, "delegated", &run).unwrap();
        let events = database.run_events(&id, cursor).unwrap().unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 2);
        assert_eq!(events["events"][0]["verification"]["status"], "interrupted");
        assert_eq!(events["events"][1]["verification"], next_attempt);
        let cursor = events["events"][1]["cursor"].as_i64().unwrap();

        let cancelled = database.cancel_run(&id, 65).unwrap().unwrap();
        let last = &cancelled["implementationVerification"]["checks"][1];
        assert_eq!(last["status"], "interrupted");
        assert!(last.get("durationMs").is_none());
        assert!(database.cancel_run(&id, 66).unwrap().is_none());
        assert!(database.save_run(&id, "delegated", &run).is_err());
        assert_eq!(database.load_run(&id).unwrap(), cancelled);
        let events = database.run_events(&id, cursor).unwrap().unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 1);
        assert_eq!(events["events"][0]["phase"], "cancelled");
        assert_eq!(events["events"][0]["kind"], "verification_progress");
        assert_eq!(&events["events"][0]["verification"], last);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn cancellation_records_one_event_and_cannot_cross_the_application_boundary() {
        let path =
            std::env::temp_dir().join(format!("pika-cancel-store-{}.sqlite", std::process::id()));
        let database = SqliteStore::open(path.clone()).unwrap();
        let queued = database.new_id().unwrap();
        let reviewed = database.new_id().unwrap();
        database
            .insert_run(&queued, &json!({"phase":"queued","kind":"implementation"}))
            .unwrap();
        database
            .insert_run(
                &reviewed,
                &json!({"phase":"reviewed","kind":"implementation"}),
            )
            .unwrap();

        let cancelled = database.cancel_run(&queued, 42).unwrap().unwrap();
        assert_eq!(cancelled["phase"], "cancelled");
        assert_eq!(cancelled["finishedAtMs"], 42);
        assert!(database.cancel_run(&queued, 43).unwrap().is_none());
        assert!(
            database
                .save_run(&queued, "queued", &json!({"phase":"delegated"}))
                .is_err()
        );
        assert!(database.cancel_run(&reviewed, 44).unwrap().is_none());
        assert_eq!(database.load_run(&reviewed).unwrap()["phase"], "reviewed");

        let events = database.run_events(&queued, 0).unwrap().unwrap();
        assert_eq!(events["events"].as_array().unwrap().len(), 2);
        assert_eq!(events["events"][1]["phase"], "cancelled");
        assert!(!database.pending_runs().unwrap().contains(&queued));
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn interrupted_attempts_retry_only_the_same_slot_and_reject_late_results() {
        let path = std::env::temp_dir().join(format!(
            "pika-implementation-attempt-store-{}.sqlite",
            std::process::id()
        ));
        let database = SqliteStore::open(path.clone()).unwrap();
        let run = json!({"kind":"implementation","phase":"delegated"});
        database.insert_run("run", &run).unwrap();
        for (session, slot) in [("previous-one", "one"), ("previous-two", "two")] {
            database
                .begin_implementation_attempt("run", session, "tests", Some(slot), 10)
                .unwrap();
        }
        database.interrupt_abandoned_attempts(20).unwrap();
        database
            .begin_implementation_attempt("run", "retry-two", "tests", Some("two"), 30)
            .unwrap();
        let checkpoint = json!({"kind":"implementation","phase":"delegated",
            "implementationReviews":[{"slot":"two"}]});
        assert!(
            database
                .finish_implementation_attempt("run", "previous-two", &checkpoint, true, 40)
                .is_err()
        );
        assert_eq!(database.load_run("run").unwrap(), run);
        database
            .finish_implementation_attempt("run", "retry-two", &checkpoint, true, 40)
            .unwrap();
        assert_eq!(database.load_run("run").unwrap(), checkpoint);
        let replay = database.run_events("run", 0).unwrap().unwrap();
        let attempts: Vec<_> = replay["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|event| event.get("attempt"))
            .collect();
        assert_eq!(attempts.len(), 6);
        assert_eq!(attempts[0].get("retryOf"), Some(&Value::Null));
        assert_eq!(attempts[4]["retryOf"], "previous-two");
        assert_eq!(attempts[4]["state"], "running");
        assert_eq!(attempts[4].get("finishedAtMs"), Some(&Value::Null));
        assert_eq!(attempts[5]["sessionId"], "retry-two");
        assert_eq!(attempts[5]["state"], "succeeded");
        std::fs::remove_file(path).unwrap();
    }
}
