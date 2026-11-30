import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { Run, SessionUsage } from "./api";

const number = new Intl.NumberFormat();
const money = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 6 });
const phases = [["queued", "Planning"], ["delegated", "Dispatch & reviews"], ["reviewed", "Synthesis"]] as const;

function duration(ms: number | undefined) {
  if (ms === undefined || ms < 0) return "Unavailable";
  if (ms < 1000) return `${number.format(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)}m ${Math.floor(ms / 1000) % 60}s`;
}

export function RunMetrics(props: { run: Run }) {
  const [now, setNow] = createSignal(Date.now());
  createEffect(() => {
    if (props.run.finishedAtMs !== undefined || props.run.submittedAtMs === undefined) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => window.clearInterval(timer));
  });
  const elapsed = (start?: number) => start === undefined ? undefined : (props.run.finishedAtMs ?? now()) - start;
  const sessions = createMemo(() => {
    const run = props.run;
    return [run.plan, ...(run.results?.map(({ result }) => result) ?? []), run.finalTurn].filter((session) => session !== undefined);
  });
  const usage = () => sessions().flatMap((session) => session.usage ? [session.usage] : []);
  const sum = (key: keyof Pick<SessionUsage, "totalTokens" | "input" | "output" | "cacheRead" | "cacheWrite" | "cost" | "modelCalls">) =>
    usage().reduce((total, value) => total + value[key], 0);

  return (
    <section class="card run-metrics" aria-labelledby="metrics-title">
      <div class="card-header">
        <h2 id="metrics-title">Usage & duration</h2>
        <Show when={usage().length > 0 && usage().every(({ source }) => source === "fixture")}><span class="count">Test model</span></Show>
      </div>
      <div class="metrics-content">
        <dl class="metric-summary">
          <div><dt>Tokens</dt><dd>{usage().length ? number.format(sum("totalTokens")) : "Unavailable"}</dd></div>
          <div><dt>Estimated cost</dt><dd>{usage().length ? money.format(sum("cost")) : "Unavailable"}</dd></div>
          <div><dt>Total elapsed</dt><dd>{duration(elapsed(props.run.submittedAtMs))}</dd></div>
        </dl>
        <details class="profile-source">
          <summary>Usage and timing breakdown</summary>
          <dl class="metrics-breakdown">
            <Show when={usage().length > 0}>
              <For each={([
                ["input", "Input tokens"], ["output", "Output tokens"], ["cacheRead", "Cache read"],
                ["cacheWrite", "Cache write"], ["modelCalls", "Model calls"],
              ] as const)}>{([key, label]) => <div><dt>{label}</dt><dd>{number.format(sum(key))}</dd></div>}</For>
            </Show>
            <Show when={props.run.submittedAtMs !== undefined && props.run.startedAtMs !== undefined}>
              <div><dt>Queue wait</dt><dd>{duration(props.run.startedAtMs! - props.run.submittedAtMs!)}</dd></div>
            </Show>
            <For each={phases}>{([key, label]) => <div><dt>{label}</dt><dd>{duration(props.run.phaseDurationMs?.[key])}</dd></div>}</For>
          </dl>
        </details>
        <Show when={usage().length > 0 && usage().length < sessions().length}><p class="muted">Some sessions did not report usage.</p></Show>
      </div>
    </section>
  );
}
