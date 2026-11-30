import { createContext, createResource, Show, useContext, type JSX } from "solid-js";

const placeholder = "{traceId}";
const sampleId = "a".repeat(32);
type TraceTemplate = { prefix: string; suffix: string };

function validTraceId(value: string) {
  return /^[a-f0-9]{32}$/.test(value) && value !== "0".repeat(32);
}

function traceTemplate(value: unknown): TraceTemplate | undefined {
  if (typeof value !== "string" || new TextEncoder().encode(value).length > 2_048 ||
      /[\s\u0000-\u001f\u007f-\u009f\\]/u.test(value)) return;
  const [prefix, suffix, extra] = value.split(placeholder);
  if (suffix === undefined || extra !== undefined) return;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes("@") || authority.includes(placeholder)) return;
  try {
    const sample = new URL(prefix + sampleId + suffix);
    if (sample.username || sample.password) return;
    const loopback = sample.hostname === "localhost" || sample.hostname === "[::1]" ||
      /^127(?:\.\d{1,3}){3}$/.test(sample.hostname);
    if (sample.protocol === "https:" || sample.protocol === "http:" && loopback) return { prefix, suffix };
  } catch {}
}

function traceViewerLoader(load: () => Promise<unknown>) {
  let template: Promise<TraceTemplate | undefined> | undefined;
  return () => template ??= Promise.resolve().then(load)
    .then((value) => {
      if (typeof value === "object" && value !== null && "template" in value) {
        return traceTemplate(value.template);
      }
    }).catch(() => undefined);
}

const TraceViewer = createContext(traceViewerLoader(async () => {
  const response = await fetch("/v1/trace-viewer", {
    credentials: "omit", redirect: "error", signal: AbortSignal.timeout(5_000),
  });
  if (response.ok) return response.json();
}));

export function TraceViewerProvider(props: { load: () => Promise<unknown>; children: JSX.Element }) {
  const loader = traceViewerLoader(() => props.load());
  return <TraceViewer.Provider value={loader}>{props.children}</TraceViewer.Provider>;
}

export function TraceReference(props: { id: string }) {
  const viewerConfig = useContext(TraceViewer);
  const [template] = createResource(() => validTraceId(props.id), viewerConfig);
  const href = () => {
    const viewer = template();
    if (viewer && validTraceId(props.id)) return viewer.prefix + props.id + viewer.suffix;
  };
  return <Show when={href()} fallback={<code>{props.id}</code>}>{(url) =>
    <a href={url()} target="_blank" rel="noopener noreferrer" aria-label={`Open trace ${props.id} in a new tab`}>
      <code>{props.id}</code>
    </a>
  }</Show>;
}
