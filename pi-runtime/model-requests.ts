import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ModelBudget } from "./model-budget.ts";
import { isRecord } from "./review.ts";
import { startSpan, type Span } from "./telemetry.ts";

export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };
type StreamSetup = typeof import("@earendil-works/pi-ai").lazyStream;
type EstimateTokens = typeof import("@earendil-works/pi-coding-agent").estimateTokens;

export type ModelRequestRecord = {
  requestId: string;
  span: Span;
  provider: string;
  model: string;
  outcome: "succeeded" | "failed" | "cancelled";
  usage: Tokens | null;
  billing?: ModelBudget["scope"];
  firstOutputMs?: number;
  outputTokensPerSecond?: number;
};

function reportsOpenAIUsage(api: string, event: unknown) {
  if (!isRecord(event)) return false;
  if (api === "openai-responses" || api === "openai-codex-responses") {
    const usage = isRecord(event.response) ? event.response.usage : undefined;
    return isRecord(usage) && typeof usage.input_tokens === "number" && typeof usage.output_tokens === "number";
  }
  if (api !== "openai-completions") return false;
  const firstChoice = Array.isArray(event.choices) ? event.choices[0] : undefined;
  const direct = event.usage;
  const usage = isRecord(direct) ? direct : isRecord(firstChoice) ? firstChoice.usage : undefined;
  return isRecord(usage) && typeof usage.prompt_tokens === "number" && typeof usage.completion_tokens === "number";
}

export function observeModelRequests({ runtime, agent, directory, requests, budget, lazyStream, estimateTokens }: {
  runtime: ModelRuntime;
  agent: { traceId: string; spanId: string };
  directory: string;
  requests: ModelRequestRecord[];
  budget?: ModelBudget;
  lazyStream: StreamSetup;
  estimateTokens: EstimateTokens;
}) {
  const streamSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) => {
    if (model.api === "pi-virtual") return streamSimple(model, context, options);
    const requestId = randomUUID();
    let timing: ReturnType<typeof startSpan> | undefined;
    let started = 0;
    let first: number | undefined;
    let last: number | undefined;
    let explicitUsage = false;
    const open = () => {
      timing = startSpan(agent.traceId, agent.spanId);
      started = performance.now();
      return streamSimple(model, context, {
        ...options,
        ...(budget ? { maxRetries: 0 } : {}),
        onProviderStreamEvent(data, actualModel) {
          explicitUsage ||= reportsOpenAIUsage(actualModel.api, data);
          return options?.onProviderStreamEvent?.(data, actualModel);
        },
      });
    };
    const source = budget ? lazyStream(model, async () => {
      options?.signal?.throwIfAborted();
      const messageTokens = context.messages.reduce((sum, entry) => sum + estimateTokens(entry), 0);
      const toolTokens = Math.ceil(Buffer.byteLength(JSON.stringify(context.tools ?? [])) / 4);
      await budget.reserve(requestId, model.provider, model.id, {
        input: messageTokens + toolTokens, output: options?.maxTokens ?? model.maxTokens, cacheRead: 0, cacheWrite: 0,
      });
      return open();
    }, undefined, options?.signal) : open();
    const iterate = source[Symbol.asyncIterator].bind(source);
    source[Symbol.asyncIterator] = async function* () {
      for await (const event of { [Symbol.asyncIterator]: iterate }) {
        if ((event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta") && event.delta.length) {
          last = performance.now();
          first ??= last;
        }
        yield event;
      }
    };
    const result = source.result.bind(source);
    let observed: ReturnType<typeof result> | undefined;
    source.result = () => observed ??= result().then(async (message) => {
      if (!timing) return message;
      const { input, output, cacheRead, cacheWrite } = message.usage;
      const counts = [input, output, cacheRead, cacheWrite];
      const reported = counts.every((count) => Number.isSafeInteger(count) && count >= 0)
        && (explicitUsage || counts.some((count) => count > 0));
      const outcome = message.stopReason === "error" ? "failed" : message.stopReason === "aborted" ? "cancelled" : "succeeded";
      const record: ModelRequestRecord = {
        requestId, span: timing.finish(), provider: message.provider, model: message.model, outcome,
        usage: reported ? { input, output, cacheRead, cacheWrite } : null,
        ...(budget ? { billing: budget.scope } : {}),
        ...(first !== undefined ? { firstOutputMs: first - started } : {}),
        ...(reported && first !== undefined && last !== undefined && last > first
          ? { outputTokensPerSecond: output / ((last - first) / 1000) } : {}),
      };
      requests.push(record);
      const journal = await persistModelRequest(directory, record);
      if (budget) await budget.settle(journal, { requestId, usage: record.usage, billing: budget.scope });
      return message;
    });
    return source;
  };
}

async function persistModelRequest(directory: string, record: ModelRequestRecord) {
  const journal = join(directory, "model-requests");
  await mkdir(journal, { recursive: true, mode: 0o700 });
  const scratch = join(journal, `.${record.requestId}.pending`);
  await writeFile(scratch, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
  await rename(scratch, join(journal, `${record.requestId}.json`));
  return journal;
}
