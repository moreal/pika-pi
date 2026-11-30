use std::{borrow::Cow, collections::HashMap, ops::Range};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::Finding;
use crate::review_snapshots::SnapshotLines;

pub(super) const MAX_REPORT_BYTES: usize = 32 * 1024;

pub(super) trait LineEvidence: Sync {
    fn contains(&self, file: &str, line: u32, excerpt: &str) -> bool;
}

impl LineEvidence for SnapshotLines {
    fn contains(&self, file: &str, line: u32, excerpt: &str) -> bool {
        !excerpt.trim().is_empty()
            && self
                .line(file, line)
                .is_some_and(|text| text.contains(excerpt))
    }
}

impl LineEvidence for ChangedLines<'_> {
    fn contains(&self, file: &str, line: u32, excerpt: &str) -> bool {
        ChangedLines::contains(self, file, line, excerpt)
    }
}

pub(super) fn valid_text(text: &str, limit: usize) -> bool {
    !text.trim().is_empty()
        && text.len() <= limit
        && text
            .chars()
            .all(|ch| !ch.is_ascii_control() || matches!(ch, '\t' | '\r' | '\n'))
}

#[derive(Deserialize, Serialize)]
struct Citation<'a> {
    file: &'a str,
    line: u32,
    evidence: &'a str,
}

#[derive(Deserialize, Serialize)]
pub(super) struct SourceReport<'a> {
    profile: &'a str,
    #[serde(borrow)]
    evidence: Vec<Citation<'a>>,
    pub(super) findings: Vec<Finding>,
}

impl<'a> SourceReport<'a> {
    pub(super) fn parse(report: &'a Value) -> Option<Self> {
        let report = Self::deserialize(report).ok()?;
        let valid = report
            .evidence
            .iter()
            .all(|item| valid_location(item.file, item.line, item.evidence))
            && report.findings.iter().all(|item| {
                valid_location(&item.file, item.line, &item.evidence)
                    && valid_text(&item.message, 1200)
                    && matches!(item.severity.as_str(), "info" | "warning" | "error")
            });
        (valid && serde_json::to_vec(&report).is_ok_and(|bytes| bytes.len() <= MAX_REPORT_BYTES))
            .then_some(report)
    }

    pub(super) fn supported_by(&self, lines: &dyn LineEvidence) -> bool {
        self.evidence
            .iter()
            .all(|citation| lines.contains(citation.file, citation.line, citation.evidence))
            && self
                .findings
                .iter()
                .all(|finding| lines.contains(&finding.file, finding.line, &finding.evidence))
    }
}

fn valid_location(file: &str, line: u32, excerpt: &str) -> bool {
    line > 0 && valid_text(file, 4096) && valid_text(excerpt, 500)
}

pub(super) struct ChangedLines<'a>(HashMap<Cow<'a, str>, Vec<(u32, &'a str)>>);

#[derive(Default)]
struct Side<'a> {
    path: Option<Cow<'a, str>>,
    lines: Range<u32>,
}

pub(super) fn is_review_patch(patch: &str) -> bool {
    let metadata_change = patch
        .lines()
        .skip_while(|line| !line.starts_with("diff --git "))
        .skip(1)
        .any(|line| {
            line.starts_with("new file mode ")
                || line.starts_with("deleted file mode ")
                || line.starts_with("new mode ")
                || line.starts_with("rename to ")
                || line.starts_with("copy to ")
                || line == "GIT binary patch"
                || (line.starts_with("Binary files ") && line.ends_with(" differ"))
        });
    metadata_change || !ChangedLines::from_patch(patch).0.is_empty()
}

impl<'a> ChangedLines<'a> {
    pub(super) fn from_patch(patch: &'a str) -> Self {
        let mut changes = Self(HashMap::new());
        let (mut old, mut new) = (Side::default(), Side::default());
        for record in patch.lines() {
            if record.starts_with("diff --git ") {
                (old, new) = (Side::default(), Side::default());
            } else if let Some((before, after)) = hunk(record) {
                (old.lines, new.lines) = (before, after);
            } else if old.lines.is_empty() && new.lines.is_empty() {
                if let Some(header) = record.strip_prefix("--- ") {
                    old.path = file_path(header);
                    new.path = None;
                } else if let Some(header) = record.strip_prefix("+++ ") {
                    new.path = file_path(header);
                }
            } else {
                match record.as_bytes().first() {
                    Some(b'-') => changes.add(&mut old, &record[1..]),
                    Some(b'+') => changes.add(&mut new, &record[1..]),
                    Some(b' ') => {
                        old.lines.next();
                        new.lines.next();
                    }
                    _ if record == r"\ No newline at end of file" => {}
                    _ => (old.lines, new.lines) = (0..0, 0..0),
                }
            }
        }
        for lines in changes.0.values_mut() {
            lines.sort_unstable_by_key(|(line, _)| *line);
        }
        changes
    }

    fn add(&mut self, side: &mut Side<'a>, text: &'a str) {
        let (Some(line), Some(path)) = (side.lines.next(), &side.path) else {
            return;
        };
        if let Some(lines) = self.0.get_mut(path.as_ref()) {
            lines.push((line, text));
        } else {
            self.0.insert(path.clone(), vec![(line, text)]);
        }
    }

    pub(super) fn contains(&self, file: &str, number: u32, excerpt: &str) -> bool {
        !excerpt.trim().is_empty()
            && self.0.get(file).is_some_and(|lines| {
                let index = lines.partition_point(|(line, _)| *line < number);
                lines[index..]
                    .iter()
                    .take_while(|(line, _)| *line == number)
                    .any(|(_, text)| text.contains(excerpt))
            })
    }

    pub(super) fn supports(&self, citations: &Value, findings: &[Finding]) -> bool {
        Vec::<Citation<'_>>::deserialize(citations).is_ok_and(|cited| {
            cited
                .iter()
                .all(|citation| self.contains(citation.file, citation.line, citation.evidence))
        }) && findings
            .iter()
            .all(|finding| self.contains(&finding.file, finding.line, &finding.evidence))
    }
}

fn hunk(record: &str) -> Option<(Range<u32>, Range<u32>)> {
    let mut fields = record.strip_prefix("@@ ")?.split_ascii_whitespace();
    let old = line_range(fields.next()?.strip_prefix('-')?)?;
    let new = line_range(fields.next()?.strip_prefix('+')?)?;
    (fields.next() == Some("@@")).then_some((old, new))
}

fn line_range(value: &str) -> Option<Range<u32>> {
    let (start, count) = value.split_once(',').unwrap_or((value, "1"));
    let start: u32 = start.parse().ok()?;
    let count: u32 = count.parse().ok()?;
    (start > 0 || count == 0).then_some(start..start.checked_add(count)?)
}

fn file_path(header: &str) -> Option<Cow<'_, str>> {
    let path = header.split_once('\t').map_or(header, |(name, _)| name);
    if path == "/dev/null" {
        return None;
    }
    if path.starts_with('"') {
        let decoded = unquote_path(path.strip_prefix('"')?.strip_suffix('"')?)?;
        return Some(Cow::Owned(strip_prefix(&decoded).to_owned()));
    }
    Some(Cow::Borrowed(strip_prefix(path)))
}

fn strip_prefix(path: &str) -> &str {
    path.strip_prefix("a/")
        .or_else(|| path.strip_prefix("b/"))
        .unwrap_or(path)
}

fn unquote_path(path: &str) -> Option<String> {
    let mut bytes = path.bytes();
    let mut decoded = Vec::with_capacity(path.len());
    while let Some(byte) = bytes.next() {
        let value = if byte == b'\\' {
            match bytes.next()? {
                b'a' => 7,
                b'b' => 8,
                b't' => b'\t',
                b'n' => b'\n',
                b'v' => 11,
                b'f' => 12,
                b'r' => b'\r',
                escape @ (b'\\' | b'"') => escape,
                first @ b'0'..=b'3' => {
                    let second = bytes.next()?;
                    let third = bytes.next()?;
                    if !(b'0'..=b'7').contains(&second) || !(b'0'..=b'7').contains(&third) {
                        return None;
                    }
                    (first - b'0') * 64 + (second - b'0') * 8 + (third - b'0')
                }
                _ => return None,
            }
        } else {
            byte
        };
        decoded.push(value);
    }
    String::from_utf8(decoded).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn grounds_additions_and_removals_at_their_respective_revisions() {
        let patch = r#"diff --git "a/caf\303\251.rs" "b/caf\303\251.rs"
--- "a/caf\303\251.rs"
+++ "b/caf\303\251.rs"
@@ -3,2 +7,2 @@
-  let old = true;
+  let new = false;
   let unchanged = true;
\ No newline at end of file
diff --git a/new.txt b/new.txt
--- /dev/null
+++ b/new.txt
@@ -0,0 +1 @@
+added
"#;
        let changed = ChangedLines::from_patch(patch);
        assert!(changed.supports(
            &json!([
                {"file":"café.rs","line":3,"evidence":"old = true"},
                {"file":"café.rs","line":7,"evidence":"new = false"},
                {"file":"new.txt","line":1,"evidence":"added"}
            ]),
            &[],
        ));
        for (file, line, excerpt) in [
            ("café.rs", 7, "old"),
            ("café.rs", 8, "unchanged"),
            ("new.txt", 2, "added"),
            ("elsewhere.txt", 1, "added"),
            ("new.txt", 1, "  "),
        ] {
            assert!(!changed.contains(file, line, excerpt));
        }
    }

    #[test]
    fn preserves_both_sides_when_changed_lines_have_the_same_number() {
        let changed = ChangedLines::from_patch(
            "diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-before\n+after\n",
        );
        assert!(changed.contains("file", 1, "before"));
        assert!(changed.contains("file", 1, "after"));
        assert!(!changed.supports(&json!([{"file":"file","line":1}]), &[]));
    }
}
