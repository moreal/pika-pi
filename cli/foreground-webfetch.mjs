import { Resolver } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { rootCertificates } from "node:tls";

const maxURLBytes = 2_048;
const maxBodyBytes = 48 * 1024;
const maxAddresses = 32;
const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ipv4Reserved = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) ipv4Reserved.addSubnet(address, prefix, "ipv4");
const ipv6Global = new BlockList();
ipv6Global.addSubnet("2000::", 3, "ipv6");
const ipv6Reserved = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3ffe::", 16], ["3fff::", 20],
]) ipv6Reserved.addSubnet(address, prefix, "ipv6");

class WebFetchError extends Error {}

function parseURL(input) {
  if (typeof input !== "string" || Buffer.byteLength(input) > maxURLBytes || /[\u0000-\u0020\u007f\\#]/.test(input)) {
    throw new WebFetchError("WebFetch requires an absolute HTTPS URL without credentials or fragments");
  }
  const authority = /^https:\/\/([^/?#]+)/i.exec(input)?.[1];
  if (!authority || authority.includes("@")) {
    throw new WebFetchError("WebFetch requires an absolute HTTPS URL without credentials or fragments");
  }
  const url = URL.parse(input);
  const labels = url?.hostname.split(".");
  if (url?.protocol !== "https:" || url.username || url.password || url.port === "0" || url.hostname.length > 253 ||
      isIP(url.hostname) || labels.length < 2 || !labels.every((label) => domainLabel.test(label))) {
    throw new WebFetchError("WebFetch requires a public HTTPS hostname");
  }
  return url;
}

function publicAddress(address) {
  if (typeof address !== "string" || address.includes("%")) return undefined;
  const family = isIP(address);
  if (family === 4 && !ipv4Reserved.check(address, "ipv4") ||
      family === 6 && ipv6Global.check(address, "ipv6") && !ipv6Reserved.check(address, "ipv6")) {
    return { address, family };
  }
}

async function resolveAddresses(hostname, signal) {
  const resolver = new Resolver({ timeout: 2_000, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const batches = await Promise.all(["resolve4", "resolve6"].map(async (method) => {
      try {
        return await resolver[method](hostname + ".");
      } catch (error) {
        if (error.code === "ENODATA") return [];
        throw error;
      }
    }));
    return batches.flat();
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

async function withinDeadline(action, signal) {
  signal.throwIfAborted();
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return action();
    }), cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function responseContentType(header) {
  if (typeof header !== "string") throw new WebFetchError("WebFetch response requires a text content type");
  const [mediaType, ...parameters] = header.toLowerCase().split(";").map((part) => part.trim());
  if (!/^(?:text\/[a-z0-9!#$&^_.+-]+|application\/(?:[a-z0-9!#$&^_.+-]+\+)?(?:json|xml)|application\/(?:x-)?yaml)$/.test(mediaType)) {
    throw new WebFetchError("WebFetch response requires a text content type");
  }
  for (const parameter of parameters.filter((value) => /^charset\s*=/i.test(value))) {
    if (!/^charset\s*=\s*(?:utf-?8|us-ascii|"(?:utf-?8|us-ascii)")$/.test(parameter)) {
      throw new WebFetchError("WebFetch response must use UTF-8");
    }
  }
  return mediaType;
}

async function readResponse(response, url) {
  const status = response.statusCode;
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new WebFetchError("WebFetch received an unsupported HTTP status");
  }
  if (status >= 300 && status < 400) throw new WebFetchError("WebFetch does not follow redirects");
  const {
    "content-type": type,
    "content-encoding": encoding,
    "transfer-encoding": transfer,
    "content-length": length,
  } = response.headers;
  if ((encoding !== undefined && !/^identity$/i.test(encoding)) ||
      (transfer !== undefined && !/^chunked$/i.test(transfer))) {
    throw new WebFetchError("WebFetch does not accept encoded responses");
  }
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > maxBodyBytes)) {
    throw new WebFetchError("WebFetch response exceeds 48 KiB");
  }
  const contentType = type === undefined && (status === 204 || status === 205) ? "" : responseContentType(type);
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new WebFetchError("WebFetch response exceeds 48 KiB");
    chunks.push(chunk);
  }
  if (size > 0 && !contentType) throw new WebFetchError("WebFetch response requires a text content type");
  let body;
  try {
    body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
  } catch {
    throw new WebFetchError("WebFetch response must use UTF-8");
  }
  return { url: url.href, status, contentType, body };
}

async function getText(url, address, signal, request) {
  let client;
  let response;
  try {
    await withinDeadline(() => new Promise((resolve, reject) => {
      client = request({
        protocol: "https:", hostname: url.hostname, port: url.port || 443,
        servername: url.hostname, rejectUnauthorized: true, ca: rootCertificates,
        agent: false, method: "GET", path: url.pathname + url.search,
        family: address.family, autoSelectFamily: false, maxHeaderSize: 8 * 1024, signal,
        headers: { accept: "text/*, application/json, application/xml, application/yaml", "accept-encoding": "identity" },
        lookup(hostname, options, callback) {
          if (hostname !== url.hostname) return callback(new WebFetchError("Unexpected WebFetch hostname"));
          if (options.all) return callback(null, [address]);
          return callback(null, address.address, address.family);
        },
      }, (incoming) => {
        response = incoming;
        incoming.on("error", () => {});
        resolve();
      });
      client.on("error", reject);
      client.on("upgrade", (_incoming, socket) => {
        socket.destroy();
        reject(new WebFetchError("WebFetch does not accept protocol upgrades"));
      });
      client.end();
    }), signal);
    return await withinDeadline(() => readResponse(response, url), signal);
  } finally {
    response?.destroy();
    client?.destroy();
  }
}

export function createWebFetch({ origins, timeoutMs }, { resolve = resolveAddresses, request = httpsRequest } = {}) {
  if (!Array.isArray(origins) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) {
    throw new WebFetchError("Invalid WebFetch policy");
  }
  const allowed = new Set(origins.map((origin) => {
    const parsed = parseURL(origin);
    if (!/^https:\/\/[^/?#]+\/?$/i.test(origin)) throw new WebFetchError("WebFetch requires exact HTTPS origins");
    return parsed.origin;
  }));
  return async (input, signal) => {
    const url = parseURL(input);
    if (!allowed.has(url.origin)) throw new WebFetchError("WebFetch origin is not permitted");
    const deadline = new AbortController();
    const lifetime = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    lifetime.throwIfAborted();
    const timer = setTimeout(() => deadline.abort(new WebFetchError("WebFetch timed out")), timeoutMs);
    try {
      let answers;
      try {
        answers = await withinDeadline(() => resolve(url.hostname, lifetime), lifetime);
      } catch {
        lifetime.throwIfAborted();
        throw new WebFetchError("WebFetch could not resolve a public address");
      }
      if (!Array.isArray(answers) || answers.length === 0 || answers.length > maxAddresses) {
        throw new WebFetchError("WebFetch requires a bounded set of public addresses");
      }
      const addresses = answers.map(publicAddress);
      if (addresses.includes(undefined)) throw new WebFetchError("WebFetch requires all DNS answers to be public");
      return await getText(url, addresses[0], lifetime, request);
    } catch (error) {
      lifetime.throwIfAborted();
      if (error instanceof WebFetchError) throw error;
      throw new WebFetchError("WebFetch HTTPS request failed");
    } finally {
      clearTimeout(timer);
    }
  };
}
