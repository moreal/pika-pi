use std::{env, time::Duration};

use percent_encoding::percent_decode_str;
use reqwest::{
    Client, Url,
    header::{HeaderMap, HeaderName, HeaderValue},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;

pub(crate) type TraceSender = mpsc::Sender<Value>;

pub(crate) fn from_env() -> Option<TraceSender> {
    if env::var("OTEL_SDK_DISABLED").is_ok_and(|value| value.eq_ignore_ascii_case("true"))
        || setting(&["OTEL_TRACES_EXPORTER"]).as_deref() == Some("none")
        || setting(&[
            "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
            "OTEL_EXPORTER_OTLP_PROTOCOL",
        ])
        .is_some_and(|protocol| protocol != "http/json")
    {
        return None;
    }
    let specific = setting(&["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"]);
    let mut url = Url::parse(
        &specific
            .clone()
            .or_else(|| setting(&["OTEL_EXPORTER_OTLP_ENDPOINT"]))?,
    )
    .ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    if specific.is_none() {
        url.set_path(&format!("{}/v1/traces", url.path().trim_end_matches('/')));
    }
    let mut headers = HeaderMap::new();
    for entry in setting(&[
        "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
        "OTEL_EXPORTER_OTLP_HEADERS",
    ])
    .unwrap_or_default()
    .split(',')
    {
        if let Some((name, value)) = entry.split_once('=') {
            let name = HeaderName::from_bytes(name.trim().as_bytes()).ok()?;
            let mut value =
                HeaderValue::from_bytes(&percent_decode_str(value.trim()).collect::<Vec<_>>())
                    .ok()?;
            value.set_sensitive(true);
            headers.insert(name, value);
        }
    }
    headers.remove(reqwest::header::CONTENT_TYPE);
    let timeout = setting(&[
        "OTEL_EXPORTER_OTLP_TRACES_TIMEOUT",
        "OTEL_EXPORTER_OTLP_TIMEOUT",
    ])
    .and_then(|value| value.parse().ok())
    .filter(|value| *value > 0)
    .unwrap_or(1_000);
    let client = Client::builder()
        .default_headers(headers)
        .timeout(Duration::from_millis(timeout))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let service = setting(&["OTEL_SERVICE_NAME"]).unwrap_or_else(|| "pika-pi-central".into());
    Some(dispatch(client, url, service))
}

fn setting(names: &[&str]) -> Option<String> {
    names
        .iter()
        .find_map(|name| env::var(name).ok().filter(|value| !value.is_empty()))
}

fn dispatch(client: Client, url: Url, service: String) -> TraceSender {
    let (sender, mut receiver) = mpsc::channel::<Value>(64);
    tokio::spawn(async move {
        let resource = json!({"attributes":[attribute("service.name", &service)]});
        let scope = json!({"name":"pika-pi.central"});
        while let Some(spans) = receiver.recv().await {
            let body = json!({"resourceSpans":[{"resource":resource,"scopeSpans":[{"scope":scope,"spans":spans}]}]});
            let _ = client.post(url.clone()).json(&body).send().await;
        }
    });
    sender
}

fn attribute(key: &str, value: &str) -> Value {
    json!({"key":key,"value":{"stringValue":value}})
}

pub(crate) fn span_id(trace: &str, name: &str, generation: i32) -> String {
    let digest = Sha256::digest(format!("pika-review-span:{trace}:{name}:{generation}"));
    hex::encode(&digest[..8])
}

pub(crate) struct Span<'a> {
    pub trace: &'a str,
    pub id: &'a str,
    pub parent: Option<&'a str>,
    pub name: &'a str,
    pub start: f64,
    pub end: f64,
    pub outcome: &'a str,
}

impl Span<'_> {
    pub(crate) fn encode(self, tags: &[(&str, &str)]) -> Value {
        let mut attributes = vec![attribute("pika.outcome", self.outcome)];
        attributes.extend(tags.iter().map(|(key, value)| attribute(key, value)));
        let nanos = |millis: f64| ((millis * 1_000.0).round() as i128 * 1_000).to_string();
        let mut span = json!({
            "traceId": self.trace, "spanId": self.id, "name": self.name, "kind": 1, "flags": 1,
            "startTimeUnixNano": nanos(self.start), "endTimeUnixNano": nanos(self.end.max(self.start)),
            "attributes": attributes, "status": {"code": match self.outcome {
                "failed" | "cancelled" | "expired" | "interrupted" => 2,
                _ => 1,
            }},
        });
        if let Some(parent) = self.parent {
            span["parentSpanId"] = json!(parent);
        }
        span
    }
}
