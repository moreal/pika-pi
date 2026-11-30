import { randomBytes } from "node:crypto";
import type { ModelRequestRecord } from "./model-requests.ts";

export function startSpan(traceId = randomBytes(16).toString("hex"), parentSpanId?: string) {
  const span = {
    traceId,
    spanId: randomBytes(8).toString("hex"),
    ...(parentSpanId ? { parentSpanId } : {}),
    startedAtMs: Date.now(),
  };
  const started = performance.now();
  return { span, finish: () => ({ ...span, durationMs: performance.now() - started }) };
}

export type Span = ReturnType<ReturnType<typeof startSpan>["finish"]>;
export type TraceContext = Pick<Span, "traceId" | "spanId">;
type Signal = "TRACES" | "METRICS";
type Outcome = ModelRequestRecord["outcome"];
type Role = "orchestrator" | "reviewer";
type Timing = Pick<Span, "startedAtMs" | "durationMs">;
type ModelObservation = Pick<ModelRequestRecord, "provider" | "model" | "outcome" | "usage" |
  "firstOutputMs" | "outputTokensPerSecond"> & { span: Timing };
type Tags = Record<string, string>;
type Sample = { tags: Tags; value: number };

function nanos(milliseconds: number) {
  return (BigInt(Math.round(milliseconds * 1_000)) * 1_000n).toString();
}

function attributes(values: Tags) {
  return Object.entries(values).map(([key, stringValue]) => ({ key, value: { stringValue } }));
}

function exporter(signal: Signal, env = process.env) {
  if (env[`OTEL_${signal}_EXPORTER`] === "none") return;
  const prefix = `OTEL_EXPORTER_OTLP_${signal}`;
  if ((env[`${prefix}_PROTOCOL`] || env.OTEL_EXPORTER_OTLP_PROTOCOL || "http/json") !== "http/json") return;
  const signalUrl = env[`${prefix}_ENDPOINT`];
  const endpoint = signalUrl || env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) return;
  try {
    const url = new URL(endpoint);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
    if (!signalUrl) url.pathname = `${url.pathname.replace(/\/$/, "")}/v1/${signal.toLowerCase()}`;
    const headers = new Headers();
    const headerValues = env[`${prefix}_HEADERS`] || env.OTEL_EXPORTER_OTLP_HEADERS || "";
    for (const entry of headerValues.split(",")) {
      const separator = entry.indexOf("=");
      if (separator > 0) headers.set(entry.slice(0, separator).trim(), decodeURIComponent(entry.slice(separator + 1).trim()));
    }
    headers.set("Content-Type", "application/json");
    const timeout = Number(env[`${prefix}_TIMEOUT`] || env.OTEL_EXPORTER_OTLP_TIMEOUT || 1000);
    const timeoutMs = Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2_147_483_647 ? timeout : 1000;
    return async (payload: object) => {
      try {
        const response = await fetch(url, {
          method: "POST", headers, body: JSON.stringify(payload),
          redirect: "error", signal: AbortSignal.timeout(timeoutMs),
        });
        await response.body?.cancel();
      } catch {}
    };
  } catch {
    return;
  }
}

function submissionTrace(name: "pika.review.submit" | "pika.implementation.submit", run: string, env: NodeJS.ProcessEnv) {
  const { span, finish } = startSpan();
  const send = env.OTEL_SDK_DISABLED?.toLowerCase() === "true" ? undefined : exporter("TRACES", env);
  return {
    traceparent: `00-${span.traceId}-${span.spanId}-${send ? "01" : "00"}`,
    sampled: Boolean(send),
    async finish(outcome: Outcome) {
      if (!send) return;
      const resource = { attributes: attributes({ "service.name": env.OTEL_SERVICE_NAME || "pika-pi" }) };
      const submission = otlpSpan(name, finish(), outcome, { "pika.run.id": run }, 3);
      await send({ resourceSpans: [{ resource, scopeSpans: [{ scope, spans: [submission] }] }] });
    },
  };
}

export function reviewSubmissionTrace(run: string, env = process.env) {
  return submissionTrace("pika.review.submit", run, env);
}

export function implementationSubmissionTrace(run: string, env = process.env) {
  const { sampled, ...trace } = submissionTrace("pika.implementation.submit", run, env);
  return { ...trace, traceparent: sampled ? trace.traceparent : undefined };
}

export function interactiveTrace(env = process.env) {
  const root = startSpan();
  const send = env.OTEL_SDK_DISABLED?.toLowerCase() === "true" ? undefined : exporter("TRACES", env);
  return {
    parent: root.span,
    async finish(sessionId: string | undefined, outcome: Outcome) {
      if (!send) return;
      const resource = { attributes: attributes({ "service.name": env.OTEL_SERVICE_NAME || "pika-pi" }) };
      const tags: Tags = sessionId ? { "pika.session.id": sessionId } : {};
      const span = otlpSpan("pika.cli.session", root.finish(), outcome, tags);
      await send({ resourceSpans: [{ resource, scopeSpans: [{ scope, spans: [span] }] }] });
    },
  };
}

const scope = { name: "pika-pi.runtime" };
const deviceScope = { name: "pika-pi.device" };
const durationBoundsMs = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000];
const durationBoundsSeconds = durationBoundsMs.map((bound) => bound / 1_000);
const tokenBounds = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576];
const tokenRateBounds = [1, 2.5, 5, 10, 25, 50, 100, 250, 500, 1000, 2500];

function otlpSpan(name: string, span: Span, outcome: Outcome, tags: Tags, kind: 1 | 3 = 1) {
  return {
    name,
    traceId: span.traceId,
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    kind,
    flags: 1,
    startTimeUnixNano: nanos(span.startedAtMs),
    endTimeUnixNano: nanos(span.startedAtMs + span.durationMs),
    attributes: attributes(tags),
    status: { code: outcome === "succeeded" ? 1 : 2 },
  };
}

function modelTags({ provider, model, outcome }: Pick<ModelObservation, "provider" | "model" | "outcome">) {
  return {
    "gen_ai.operation.name": "chat",
    "gen_ai.provider.name": provider,
    "gen_ai.request.model": model,
    "pika.outcome": outcome,
  };
}

function totalInput(usage: NonNullable<ModelRequestRecord["usage"]>) {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

function modelSpan(request: ModelRequestRecord, traceTags: Tags) {
  const { span, model, outcome, usage, firstOutputMs, outputTokensPerSecond } = request;
  const encoded = otlpSpan(`chat ${model}`, span, outcome, {
    ...traceTags, ...modelTags(request), "pika.model.request.id": request.requestId,
  }, 3);
  const tokens = usage ? [
    { key: "gen_ai.usage.input_tokens", value: { intValue: String(totalInput(usage)) } },
    { key: "gen_ai.usage.output_tokens", value: { intValue: String(usage.output) } },
    { key: "gen_ai.usage.cache_read.input_tokens", value: { intValue: String(usage.cacheRead) } },
    { key: "gen_ai.usage.cache_write.input_tokens", value: { intValue: String(usage.cacheWrite) } },
  ] : [];
  const timing = [
    { key: "pika.model.time_to_first_output", value: firstOutputMs === undefined ? undefined : firstOutputMs / 1_000 },
    { key: "pika.model.output_tokens_per_second", value: outputTokensPerSecond },
  ].flatMap(({ key, value }) => value === undefined ? [] : [{ key, value: { doubleValue: value } }]);
  return { ...encoded, attributes: [...encoded.attributes, ...tokens, ...timing] };
}

function histogram(name: string, unit: string, bounds: number[]) {
  const series = new Map<string, { tags: Tags; count: number; sum: number; buckets: number[] }>();
  return {
    record({ tags, value }: Sample) {
      const key = JSON.stringify(tags);
      let point = series.get(key);
      if (!point) {
        point = { tags, count: 0, sum: 0, buckets: Array.from({ length: bounds.length + 1 }, () => 0) };
        series.set(key, point);
      }
      const bucket = bounds.findIndex((limit) => value <= limit);
      point.buckets[bucket < 0 ? bounds.length : bucket]++;
      point.count++;
      point.sum += value;
    },
    encode(span: Timing, aggregationTemporality: 1 | 2) {
      const startTimeUnixNano = nanos(span.startedAtMs);
      const timeUnixNano = nanos(span.startedAtMs + span.durationMs);
      return {
        name,
        unit,
        histogram: {
          aggregationTemporality,
          dataPoints: Array.from(series.values(), ({ tags, count, sum, buckets }) => ({
            attributes: attributes(tags),
            startTimeUnixNano,
            timeUnixNano,
            count: String(count),
            sum,
            explicitBounds: bounds,
            bucketCounts: buckets.map(String),
          })),
        },
      };
    },
  };
}

function modelHistograms() {
  const durations = histogram("gen_ai.client.operation.duration", "s", durationBoundsSeconds);
  const tokens = histogram("gen_ai.client.token.usage", "{token}", tokenBounds);
  const firstOutputs = histogram("pika.model.time_to_first_output", "s", durationBoundsSeconds);
  const outputRates = histogram("pika.model.output_tokens_per_second", "{token}/s", tokenRateBounds);
  return {
    record(request: ModelObservation, role?: Role) {
      const tags = { ...modelTags(request), ...(role ? { "pika.agent.role": role } : {}) };
      durations.record({ tags, value: request.span.durationMs / 1_000 });
      if (request.usage) {
        tokens.record({ tags: { ...tags, "gen_ai.token.type": "input" }, value: totalInput(request.usage) });
        tokens.record({ tags: { ...tags, "gen_ai.token.type": "output" }, value: request.usage.output });
      }
      if (request.firstOutputMs !== undefined) firstOutputs.record({ tags, value: request.firstOutputMs / 1_000 });
      if (request.outputTokensPerSecond !== undefined) outputRates.record({ tags, value: request.outputTokensPerSecond });
    },
    encode(span: Timing, temporality: 1 | 2) {
      return [durations, tokens, firstOutputs, outputRates].map((metric) => metric.encode(span, temporality))
        .filter(({ histogram }) => histogram.dataPoints.length > 0);
    },
  };
}

export function deviceModelMetricExporter(env = process.env) {
  if (env.OTEL_SDK_DISABLED?.toLowerCase() === "true") return;
  const send = exporter("METRICS", env);
  if (!send) return;
  const resource = { attributes: attributes({
    "service.name": env.OTEL_SERVICE_NAME || "pika-pi-device",
    "service.instance.id": env.PIKA_DEVICE_ID || randomBytes(16).toString("hex"),
  }) };
  const observations = modelHistograms();
  let pending = false;
  let sending = false;
  return async (request: ModelObservation, role?: Role) => {
    observations.record(request, role);
    pending = true;
    if (sending) return;
    sending = true;
    try {
      while (pending) {
        pending = false;
        const metrics = observations.encode({ startedAtMs: performance.timeOrigin, durationMs: performance.now() }, 2);
        await send({ resourceMetrics: [{ resource, scopeMetrics: [{ scope: deviceScope, metrics }] }] });
      }
    } finally {
      sending = false;
    }
  };
}

export function sessionTelemetry({ sessionId, role, agent, parent }: {
  sessionId: string; role: Role; agent?: string; parent?: TraceContext;
}) {
  if (process.env.OTEL_SDK_DISABLED?.toLowerCase() === "true") return;
  const sendTraces = exporter("TRACES");
  const sendMetrics = exporter("METRICS");
  if (!sendTraces && !sendMetrics) return;

  const root = startSpan(parent?.traceId, parent?.spanId);
  const traceTags = { "pika.session.id": sessionId, "pika.agent.name": agent ?? role, "pika.agent.role": role };
  const resource = { attributes: attributes({ "service.name": process.env.OTEL_SERVICE_NAME || "pika-pi" }) };
  const toolSpans: ReturnType<typeof otlpSpan>[] = [];

  return {
    root: root.span,
    recordTool(span: Span, tool: string, ok: boolean) {
      if (sendTraces) toolSpans.push(otlpSpan("pika.tool", span, ok ? "succeeded" : "failed", { ...traceTags, "pika.tool.name": tool }));
    },
    recordDelegation(span: Span, tool: "delegate" | "swarm", outcome: Outcome) {
      if (sendTraces) toolSpans.push(otlpSpan("pika.delegate", span, outcome, { ...traceTags, "pika.tool.name": tool }));
    },
    async flush(agentSpan: Span, outcome: Outcome, requests: readonly ModelRequestRecord[] = []) {
      const turnSpan = root.finish();
      const sendTurnMetrics = async () => {
        if (!sendMetrics) return;
        const agentDuration = histogram("pika.agent.duration", "ms", durationBoundsMs);
        agentDuration.record({ tags: { "pika.agent.role": role, "pika.outcome": outcome }, value: agentSpan.durationMs });
        const models = modelHistograms();
        for (const request of requests) models.record(request, role);
        const metrics = [agentDuration.encode(agentSpan, 1), ...models.encode(agentSpan, 1)];
        await sendMetrics({ resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics }] }] });
      };
      await Promise.all([
        sendTraces?.({ resourceSpans: [{ resource, scopeSpans: [{ scope, spans: [
          otlpSpan("pika.turn", turnSpan, outcome, traceTags),
          otlpSpan("pika.agent", agentSpan, outcome, traceTags),
          ...toolSpans,
          ...requests.map((request) => modelSpan(request, traceTags)),
        ] }] }] }),
        sendTurnMetrics(),
      ]);
    },
  };
}
