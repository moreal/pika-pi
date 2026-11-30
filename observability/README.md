# Model performance in Grafana

Import [model-performance.json](model-performance.json) in Grafana under **Dashboards → New → Import** and select a Prometheus data source. The dashboard opens on **Device** measurements. Select **CLI** for direct CLI calls, **Implementation** for project gateway calls, or **Group planning** for Central's observations of task group planner calls. Filter by provider, model, and outcome. [Grafana dashboard import](https://grafana.com/docs/grafana/latest/visualizations/dashboards/build-dashboards/import-dashboards/)

Each row compares per-provider and per-model p50, p95, and p99 over time. The adjacent heatmap shows the bucket distribution for the selected models combined. Select one model to inspect its distribution. The bottom panel shows the observation rate for each metric and model.

| Measurement | Observations |
| --- | --- |
| Model request duration | Elapsed model request time in seconds, including the wait for the first output. |
| Time to first output | Seconds from request start to the first observed output. Present for requests that produce output. |
| Output token throughput | Reported output tokens divided by elapsed time between the first and last observed output, in tokens per second. Requires reported usage and a measurable generation interval. |

The dashboard computes percentiles from histogram buckets, so the values are estimates. For a newly observed label set, Prometheus needs a baseline scrape and a later scrape with an increase before the charts show activity. Idle intervals have no percentile. Heatmap counts and observation rates use Grafana's rolling `$__rate_interval` window. [Prometheus histogram functions](https://prometheus.io/docs/prometheus/latest/querying/functions/#histogram_quantile) · [Grafana rate interval](https://grafana.com/docs/grafana/latest/datasources/prometheus/template-variables/#use-__rate_interval)

## Workflow performance in Grafana

Import [workflow-performance.json](workflow-performance.json) with the same
Prometheus source. Filter by workflow kind, role, stage, and outcome to
compare p50 and p95 duration and sample rates. Select **Task group** to see
group planning and planner attempts. Central exports the workflow
timeline at completion. Device and implementation model calls appear as their
settlements arrive, linked to the lease or agent attempt that made the call.
The traces include the outcome, duration, and any observed first-output timing,
output throughput, and token counts.
Central saves the timing with billing and exports live traces on a best-effort
basis. An unavailable Collector does not delay settlement.

Implementation traces include up to 16 command or edit calls per agent attempt.
Central exports a `pika.tool` span when Codex emits both the start and the
completion event. The span is a child of that attempt and carries the tool
category, timing, and outcome.

Implementation attempts also time checkout preparation and, for local
reviewers, applying the candidate patch to the isolated checkout. Grafana
shows these as `pika.sandbox.setup` and `pika.input.transfer`.

`pika.implementation.apply` measures the elapsed time from the start of Git
application until the project service saves the final result. The start time
is persisted before Git is updated, so the span includes time spent recovering
an application across a service restart.

The retry panel divides retry attempts by initial plus retry attempts. It
uses Device lease spans and durable implementation attempt spans. An
implementation attempt resumed after an interruption links to the previous
attempt in the same slot. Device budget resumes appear in the stage metrics.
Workflow labels come from fixed kinds, roles, stage names, and
outcomes. Use the trace backend for individual runs. The model token panel
shows reported tokens by runtime role and token type across model requests.
Workflow counters stay cumulative through idle periods and start over after a
Collector restart.

## Run locally

Use OpenTelemetry Collector Contrib, Prometheus, and Grafana. These configs were tested with Collector Contrib 0.133.0, Prometheus 3.5.0, and Grafana 12.1.1. From the repository root, run each server in its own terminal:

```sh
otelcol-contrib --config observability/collector.yaml
```

```sh
prometheus --config.file=observability/prometheus.yaml --web.listen-address=127.0.0.1:9090
```

Add `http://127.0.0.1:9090` as a Prometheus data source in Grafana, set the data source scrape interval to **15s**, and import the dashboards. The example Collector listens on loopback and derives workflow metrics from Central traces. Forward the trace stream to your trace storage pipeline to inspect individual runs. [Grafana Prometheus data source configuration](https://grafana.com/docs/grafana/latest/datasources/prometheus/configure/)

Configure the following environment on the Device service. Use the same variables in the shell for direct CLI calls.

```sh
export OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://127.0.0.1:4318/v1/metrics
export OTEL_EXPORTER_OTLP_METRICS_PROTOCOL=http/json
```

For a remote Device or CLI, point the URL at your reachable OTLP/HTTP endpoint. If it requires authorization, set `OTEL_EXPORTER_OTLP_METRICS_HEADERS` in the process environment. [NixOS Device configuration](../nix/README.md#device) · [OTLP/HTTP specification](https://opentelemetry.io/docs/specs/otlp/#otlphttp)

Configure Central to send workflow traces to the Collector. The Collector
derives implementation model histograms from sampled Central model call spans.

```sh
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces
export OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/json
```

Run metered Device work, submit an implementation task using a configured model
gateway, or send a direct CLI request using a configured model. Check the
Collector scrape endpoint for the histogram counts.

```sh
curl -fsS http://127.0.0.1:9464/metrics |
  awk '/^(gen_ai_client_operation_duration|pika_model_time_to_first_output|pika_model_output_tokens_per_second)_count[{]/'
```

Run more requests after the first scrape and verify that Grafana shows observations for the selected provider and model. If the throughput panel is empty, check whether the provider reported usage and produced multiple output events.

Check that the Collector exposes the Central workflow distributions and counts.

```sh
curl -fsS http://127.0.0.1:9464/metrics |
  awk '/^pika_workflow_(duration_(bucket|count)|calls)[{]/'
```

## Use an existing Collector

Reuse the processors and Prometheus exporter in [collector.yaml](collector.yaml) with an OTLP/HTTP JSON receiver. The source processor maps the instrumentation scopes `pika-pi.device` and `pika-pi.runtime` to the dashboard label `pika_telemetry_source`. Keep the exporter's `UnderscoreEscapingWithoutSuffixes` strategy so the dashboard finds the expected names. Unique run and request IDs are trace attributes and are absent from the histogram labels. [Prometheus exporter configuration](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.133.0/exporter/prometheusexporter/README.md)

The implementation pipeline derives histograms with the signal-to-metrics
connector from `pika-pi.central` spans and labels them
`pika_telemetry_source="implementation"`. It retains the provider, model,
agent role and outcome, and assigns processing timestamps to deltas before
accumulation. Central task group planner spans pass through the same pipeline
with `pika_telemetry_source="group-planning"` and the `orchestrator` role. Use
one source per comparison because a Device can report the same planner call.
[Signal-to-metrics connector](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/v0.133.0/connector/signaltometricsconnector)

Device histograms are cumulative and carry a Device instance identity. The Collector uses one batch shard and assigns processing timestamps to CLI deltas before accumulating them. This lets it count overlapping turns in processing order, including turns that finish earlier and export later. Send a given CLI metric stream to the same Collector instance. Accumulation is in memory and starts over after a Collector restart or stream expiration. [Collector delta-to-cumulative processor](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/v0.133.0/processor/deltatocumulativeprocessor)

## Verification

```sh
otelcol-contrib validate --config observability/collector.yaml
promtool check config observability/prometheus.yaml
```
