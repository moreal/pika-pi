import { readFile } from "node:fs/promises";

export async function centralClient(env) {
  const base = new URL(env.PIKA_CENTRAL_URL ?? "");
  const loopback = ["127.0.0.1", "[::1]"].includes(base.hostname);
  if ((base.protocol !== "https:" &&
      !(loopback && base.protocol === "http:" && env.PIKA_CENTRAL_ALLOW_LOOPBACK_HTTP === "1")) ||
      base.username || base.password || base.pathname !== "/" || base.search || base.hash) {
    throw new Error("PIKA_CENTRAL_URL must be an HTTPS origin");
  }
  const file = env.PIKA_ADMIN_TOKEN_FILE;
  if (!file) throw new Error("PIKA_ADMIN_TOKEN_FILE is required");
  const token = (await readFile(file, "utf8")).trim();
  if (!/^[a-f0-9]{64}$/i.test(token)) throw new Error("Invalid Central administrator token");
  async function send(path, method = "GET", body, traceparent) {
    const response = await fetch(new URL(path, base), {
      method, redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json", ...(traceparent ? { traceparent } : {}) },
      body,
    });
    const text = await response.text();
    if (!text && response.ok) return null;
    let result;
    try { result = JSON.parse(text); }
    catch {
      throw Object.assign(new Error(`Central returned HTTP ${response.status} without a JSON document`), { status: response.status });
    }
    if (!response.ok) throw Object.assign(new Error(result?.error ?? `Central returned HTTP ${response.status}`), { status: response.status });
    return result;
  }
  const request = (path, method, body, traceparent) =>
    send(path, method, JSON.stringify(body), traceparent);
  request.putJsonBytes = (path, bytes) => send(path, "PUT", bytes);
  return request;
}
