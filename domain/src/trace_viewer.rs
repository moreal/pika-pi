use std::env;
use std::fmt;
use url::{Host, Url};

const TRACE_ID: &str = "{traceId}";
const MAX_LENGTH: usize = 2_048;
const VARIABLE: &str = "PIKA_TRACE_VIEWER_URL";

#[derive(Clone)]
pub struct TraceViewer(String);

#[derive(Clone, Copy)]
pub struct TraceViewerError;

impl fmt::Display for TraceViewerError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "Invalid {VARIABLE}. Use an absolute HTTPS or loopback HTTP URL without credentials and with one {TRACE_ID} in its path, query, or fragment."
        )
    }
}

impl std::error::Error for TraceViewerError {}

impl fmt::Debug for TraceViewerError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, formatter)
    }
}

impl TraceViewer {
    pub fn from_env() -> Result<Option<Self>, TraceViewerError> {
        match env::var(VARIABLE) {
            Ok(template) => Self::parse(&template).map(Some),
            Err(env::VarError::NotPresent) => Ok(None),
            Err(env::VarError::NotUnicode(_)) => Err(TraceViewerError),
        }
    }

    pub fn parse(template: &str) -> Result<Self, TraceViewerError> {
        if template.len() > MAX_LENGTH
            || template
                .chars()
                .any(|ch| ch == '\\' || ch.is_whitespace() || ch.is_control())
            || template.matches(TRACE_ID).count() != 1
        {
            return Err(TraceViewerError);
        }
        let (scheme, rest) = template.split_once("://").ok_or(TraceViewerError)?;
        if !scheme.eq_ignore_ascii_case("https") && !scheme.eq_ignore_ascii_case("http") {
            return Err(TraceViewerError);
        }
        let offset = rest.find(['/', '?', '#']).ok_or(TraceViewerError)?;
        let (authority, selector) = rest.split_at(offset);
        if authority.is_empty() || authority.contains('@') || !selector.contains(TRACE_ID) {
            return Err(TraceViewerError);
        }
        let resolved = template.replacen(TRACE_ID, "0123456789abcdef0123456789abcdef", 1);
        let url = Url::parse(&resolved).map_err(|_| TraceViewerError)?;
        let host = url.host().ok_or(TraceViewerError)?;
        let loopback = match host {
            Host::Domain(name) => name == "localhost",
            Host::Ipv4(ip) => ip.is_loopback(),
            Host::Ipv6(ip) => ip.is_loopback(),
        };
        if url.scheme() != "https" && !(url.scheme() == "http" && loopback) {
            return Err(TraceViewerError);
        }
        Ok(Self(template.to_owned()))
    }

    pub fn template(&self) -> &str {
        &self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_https_and_loopback_http_selectors() {
        for template in [
            "https://observe.example/trace/{traceId}",
            "HTTPS://observe.example/?trace={traceId}",
            "https://observe.example/#trace/{traceId}",
            "http://localhost:16686/trace/{traceId}",
            "http://127.0.0.9/?trace={traceId}",
            "http://[::1]:16686/#{traceId}",
        ] {
            assert_eq!(TraceViewer::parse(template).unwrap().template(), template);
        }
    }

    #[test]
    fn rejects_ambiguous_or_unsafe_templates() {
        for template in [
            "",
            "//observe.example/trace/{traceId}",
            "https:observe.example/trace/{traceId}",
            "https:observe.example/?redirect=https://local.example/{traceId}",
            "https:///observe.example/trace/{traceId}",
            "javascript://observe.example/trace/{traceId}",
            "http://observe.example/trace/{traceId}",
            "http://localhost.example/trace/{traceId}",
            "http://[::]/trace/{traceId}",
            "https://{traceId}.example/trace",
            "https://observe.example:{traceId}/trace",
            "https://someone:private@observe.example/{traceId}",
            "https://@observe.example/{traceId}",
            "https://observe.example/{traceId}?again={traceId}",
            "https://observe.example/%7BtraceId%7D",
            "https://observe.example/trace",
            "https://observe.example /trace/{traceId}",
            "https://observe.example\\bad/#{traceId}",
            "https://observe.example/\t{traceId}",
        ] {
            assert!(TraceViewer::parse(template).is_err(), "{template:?}");
        }
        let long = format!(
            "https://observe.example/{}/{{traceId}}",
            "a".repeat(MAX_LENGTH)
        );
        assert!(TraceViewer::parse(&long).is_err());
    }
}
