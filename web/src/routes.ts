export const sections = {
  issues: "Issues",
  runs: "Run history",
  sessions: "Sessions",
  agents: "Agents",
  toolCalls: "Tool calls",
  devices: "Devices",
  workers: "Workers",
  profiles: "Profiles",
};

export type Section = keyof typeof sections;
export type View = Section | "review" | "new-issue" | "not-found";

const paths = {
  issues: "issues",
  runs: "runs",
  sessions: "sessions",
  agents: "agents",
  toolCalls: "tool-calls",
  devices: "devices",
  workers: "workers",
  profiles: "profiles",
} satisfies Record<Section, string>;

const recordKeys: Partial<Record<Section, string>> = {
  issues: "issue",
  profiles: "profile",
  devices: "device",
};

function isSection(value: string): value is Section {
  return Object.hasOwn(sections, value);
}

export function entityLink(section: Section, filters: Record<string, string> = {}) {
  const query = new URLSearchParams(filters);
  const key = recordKeys[section];
  const id = key && query.get(key);
  if (id && key) query.delete(key);
  const suffix = query.size ? `?${query}` : "";
  return `/${paths[section]}${id ? `/${encodeURIComponent(id)}` : ""}${suffix}`;
}

export function runLink(id: string) {
  return `/runs/${encodeURIComponent(id)}`;
}

export function reviewLink(issueId?: string) {
  return issueId ? `/issues/${encodeURIComponent(issueId)}/run` : "/runs/new";
}

export function sessionLink(runId: string | null, sessionId?: string, toolId?: string) {
  if (!sessionId) return entityLink("sessions", runId ? { run: runId } : {});
  const prefix = runId ? runLink(runId) : "";
  const tool = toolId ? `/tools/${encodeURIComponent(toolId)}` : "";
  return `${prefix}/sessions/${encodeURIComponent(sessionId)}${tool}`;
}

export function readRoute(url: URL): { view: View; query: URLSearchParams } {
  const query = new URLSearchParams(url.search);
  const route = (view: View) => ({ view, query });
  if (url.pathname === "/") {
    const legacy = query.get("view");
    if (legacy === "new-issue" || legacy === "review") return route(legacy);
    if (legacy && isSection(legacy)) return route(legacy);
    return route(query.has("run") ? "review" : "issues");
  }

  try {
    const parts = url.pathname.slice(1).replace(/\/$/, "").split("/").map(decodeURIComponent);
    const [collection, id, action, sessionId, tools, toolId] = parts;
    if (parts.length === 2 && collection === "issues" && id === "new") return route("new-issue");
    if (parts.length === 2 && collection === "runs" && id === "new") return route("review");
    if (parts.length === 3 && collection === "issues" && id && action === "run") {
      query.set("issue", id);
      return route("review");
    }
    if (parts.length === 2 && collection === "runs" && id) {
      query.set("run", id);
      return route("review");
    }
    if (collection === "runs" && id && action === "sessions" && sessionId &&
        (parts.length === 4 || (parts.length === 6 && tools === "tools" && toolId))) {
      query.set("run", id);
      query.set("session", sessionId);
      if (toolId) query.set("tool", toolId);
      return route("sessions");
    }
    if (collection === "sessions" && id &&
        (parts.length === 2 || (parts.length === 4 && action === "tools" && sessionId))) {
      query.set("session", id);
      if (sessionId) query.set("tool", sessionId);
      return route("sessions");
    }

    const section = Object.keys(paths).find((entry) => isSection(entry) && paths[entry] === collection);
    if (section && isSection(section)) {
      if (parts.length === 1) return route(section);
      const key = recordKeys[section];
      if (key && id && parts.length === 2) {
        query.set(key, id);
        return route(section);
      }
    }
  } catch {
    return route("not-found");
  }
  return route("not-found");
}
