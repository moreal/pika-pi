import { once } from "node:events";
import { chmod, lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const maxConnections = 8;
const maxRequestTarget = 8 * 1024;
const maxSocketPathBytes = 103;
const fetchPath = "/v1/fetch?url=";

function targetURL(request) {
  if (request.method !== "GET" || request.headers["content-length"] !== undefined ||
      request.headers["transfer-encoding"] !== undefined || request.url?.length > maxRequestTarget ||
      !request.url?.startsWith(fetchPath)) return;
  const encoded = request.url.slice(fetchPath.length);
  if (!encoded || /[&#]/.test(encoded)) return;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}

function respond(response, status, value) {
  if (response.destroyed) return;
  response.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
  response.end(JSON.stringify(value));
}

export async function withEgressSocket(fetchWeb, signal, execute, privateDirectory) {
  signal.throwIfAborted();
  const directory = privateDirectory ?? await mkdtemp(join(tmpdir(), "pika-egress-"));
  const lifetime = new AbortController();
  const pending = new Set();
  const sockets = new Set();
  const server = createServer({
    maxHeaderSize: maxRequestTarget, headersTimeout: 2_000, requestTimeout: 2_000, connectionsCheckingInterval: 250,
  });
  server.maxConnections = maxConnections;
  server.maxRequestsPerSocket = 1;

  async function handle(request, response) {
    const url = targetURL(request);
    if (!url) {
      respond(response, 400, { error: "Expected a GET request with one encoded HTTPS URL" });
      return;
    }
    const client = new AbortController();
    const abort = () => client.abort();
    const invocation = AbortSignal.any([signal, lifetime.signal, client.signal]);
    response.once("close", abort);
    try {
      const result = await fetchWeb(url, invocation);
      invocation.throwIfAborted();
      respond(response, 200, result);
    } catch {
      respond(response, 403, { error: "HTTPS fetch failed or was not allowed by sandbox policy" });
    } finally {
      response.removeListener("close", abort);
    }
  }

  server.on("request", (request, response) => {
    const operation = handle(request, response).catch(() => response.destroy());
    pending.add(operation);
    void operation.then(() => pending.delete(operation));
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("checkContinue", (_request, response) => respond(response, 400, { error: "Request body is not allowed" }));
  server.on("checkExpectation", (_request, response) => respond(response, 417, { error: "Expectation is not supported" }));
  server.on("connect", (_request, socket) => socket.destroy());
  server.on("upgrade", (_request, socket) => socket.destroy());

  try {
    const canonical = await realpath(directory);
    if (privateDirectory !== undefined) {
      const metadata = await lstat(directory);
      if (canonical !== directory || !metadata.isDirectory() || metadata.uid !== process.geteuid() ||
          (metadata.mode & 0o077) !== 0) {
        throw new Error("Expected a private egress socket directory");
      }
    }
    const socket = join(canonical, "socket");
    if (Buffer.byteLength(socket) > maxSocketPathBytes) throw new Error("Egress socket path is too long");
    signal.throwIfAborted();
    const listening = once(server, "listening");
    server.listen(socket);
    await listening;
    await chmod(socket, 0o600);
    signal.throwIfAborted();
    return await execute(socket);
  } finally {
    lifetime.abort();
    const closed = new Promise((resolve) => server.close(resolve));
    for (const socket of sockets) socket.destroy();
    await closed;
    await Promise.all(pending);
    if (privateDirectory === undefined) await rm(directory, { recursive: true, force: true });
  }
}
