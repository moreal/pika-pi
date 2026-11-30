import { execFile, spawn } from "node:child_process";
import { lstat, opendir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const git = promisify(execFile);
const gitOptions = ["--no-replace-objects"];
const maxSnapshot = 32 * 1024 * 1024;
const fullRevision = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export class ReviewSnapshotTooLarge extends Error {
  constructor() {
    super("Review snapshot exceeds 32 MiB");
  }
}

async function probe(args, options) {
  try {
    const { stdout } = await git("git", [...gitOptions, "rev-parse", ...args], options);
    return stdout.replace(/\n$/, "");
  } catch (error) {
    if ([1, 128].includes(error.code) || (error.code === "ENOENT" && !options.requireGit)) return undefined;
    throw error;
  }
}

function* treeFiles(tree, oidLength, sized) {
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let start = 0;
  while (start < tree.length) {
    const end = tree.indexOf(0, start);
    const tab = tree.indexOf(9, start);
    if (end < 0 || tab < 0 || tab >= end) throw new Error("Invalid Git tree record");
    const header = tree.toString("latin1", start, tab);
    const match = (sized
      ? /^(100644|100755|120000|160000) (blob|commit) ([0-9a-f]+) +([0-9]+|-)$/
      : /^(100644|100755|120000|160000) (blob|commit) ([0-9a-f]+)$/).exec(header);
    if (!match || match[3].length !== oidLength || (match[1] === "160000") !== (match[2] === "commit")) {
      throw new Error("Unsupported Git tree entry");
    }
    const [, mode, , objectId, size] = match;
    let path;
    try {
      path = utf8.decode(tree.subarray(tab + 1, end));
    } catch {
      throw new Error("Review snapshot requires UTF-8 Git paths");
    }
    if (path.includes("\\") ||
        path.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
      throw new Error("Unsafe Git path in review snapshot");
    }
    yield { path, mode, objectId, size: Number(size) };
    start = end + 1;
  }
}

function batchOutput(stdout) {
  const chunks = stdout[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);

  async function pull() {
    const { value, done } = await chunks.next();
    if (done) throw new Error("Incomplete Git blob batch");
    return value;
  }

  return {
    async header() {
      let newline = pending.indexOf(10);
      while (newline < 0 && pending.length <= 128) {
        pending = Buffer.concat([pending, await pull()]);
        newline = pending.indexOf(10);
      }
      if (newline < 0 || newline > 128) throw new Error("Invalid Git blob batch header");
      const header = pending.toString("latin1", 0, newline);
      pending = pending.subarray(newline + 1);
      return header;
    },
    async blob(size) {
      const record = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset < record.length) {
        if (pending.length === 0) pending = await pull();
        const copied = pending.copy(record, offset);
        offset += copied;
        pending = pending.subarray(copied);
      }
      if (record[size] !== 10) throw new Error("Invalid Git blob batch record");
      return record.toString("base64", 0, size);
    },
    async done() {
      return pending.length === 0 && (await chunks.next()).done;
    },
  };
}

async function verifyObjectEntries(directory, signal, scanChildren) {
  signal?.throwIfAborted();
  const entries = await opendir(directory);
  for await (const entry of entries) {
    signal?.throwIfAborted();
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error("Committed workspace requires Git object storage without symlinks");
    if (entry.name === "alternates" || entry.name === "http-alternates") {
      throw new Error("Committed workspace requires Git object storage without alternates");
    }
    if (scanChildren && entry.isDirectory()) await verifyObjectEntries(path, signal, false);
  }
}

async function validateProjectGit(cwd, signal, requireGit = false) {
  const env = {
    PATH: process.env.PATH,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
  };
  const options = { cwd: await realpath(cwd), env, signal, requireGit };
  const [checkout, selectedDirectory, selectedCommon] = await Promise.all([
    probe(["--show-toplevel"], options),
    probe(["--absolute-git-dir"], options),
    probe(["--path-format=absolute", "--git-common-dir"], options),
  ]);
  if (!checkout || !selectedDirectory || !selectedCommon) return undefined;
  const [root, directory, common] = await Promise.all([checkout, selectedDirectory, selectedCommon].map((path) => realpath(path)));
  const fromRoot = relative(root, options.cwd);
  if (isAbsolute(fromRoot) || fromRoot === ".." || fromRoot.startsWith(".." + sep)) {
    throw new Error("Git root is outside the committed workspace checkout");
  }
  const controlPath = join(root, ".git");
  const control = await lstat(controlPath);
  if (control.isDirectory()) {
    if (directory !== controlPath || common !== controlPath) throw new Error("Invalid Git control directory for the workspace");
  } else {
    const backlinkPath = join(directory, "gitdir");
    if (!control.isFile() || dirname(directory) !== join(common, "worktrees") ||
        !(await lstat(backlinkPath)).isFile() || !(await lstat(join(directory, "commondir"))).isFile()) {
      throw new Error("Committed workspace requires a local Git directory or a registered Git worktree");
    }
    const backlink = (await readFile(backlinkPath, "utf8")).replace(/\n$/, "");
    if (!backlink || await realpath(resolve(directory, backlink)) !== controlPath) {
      throw new Error("Git worktree control directory does not point back to the workspace");
    }
  }
  const objects = join(common, "objects");
  if (!(await lstat(objects)).isDirectory() || await realpath(objects) !== objects) {
    throw new Error("Committed workspace requires a local Git object directory");
  }
  await verifyObjectEntries(objects, options.signal, true);
  return {
    root,
    prefix: fromRoot ? fromRoot + "/" : "",
    env: {
      ...options.env,
      GIT_DIR: directory,
      GIT_COMMON_DIR: common,
      GIT_WORK_TREE: root,
      GIT_OBJECT_DIRECTORY: objects,
    },
  };
}

export async function committedProjectSnapshot(cwd, maxFileBytes, signal) {
  const context = await validateProjectGit(cwd, signal);
  if (!context) return undefined;
  const revision = await probe(["--verify", "--quiet", "HEAD^{commit}"], { cwd, signal, env: context.env });
  if (revision === undefined) return undefined;
  return reviewSnapshot(revision, context.env, { cwd, signal, prefix: context.prefix, maxFileBytes });
}

export async function committedRevisionSnapshot(cwd, revision, signal) {
  if (typeof revision !== "string" || !fullRevision.test(revision)) return undefined;
  const context = await validateProjectGit(cwd, signal, true);
  if (!context) return undefined;
  return reviewSnapshot(revision, context.env, { cwd: context.root, signal, requireGit: true });
}

export async function reviewSnapshot(revision, env, { cwd, signal, prefix = "", maxFileBytes, requireGit = false } = {}) {
  if (!fullRevision.test(revision)) return undefined;
  const options = { cwd, signal, requireGit, env: { ...env, GIT_NO_LAZY_FETCH: "1" } };
  if (await probe(["--is-inside-work-tree"], options) !== "true" ||
      await probe(["--verify", "--quiet", "--end-of-options", `${revision}^{commit}`], options) !== revision) {
    return undefined;
  }

  const treeish = prefix ? `${revision}:${prefix.slice(0, -1)}` : revision;
  const sized = maxFileBytes !== undefined;
  const args = [...gitOptions, "ls-tree", sized ? "-lrz" : "-rz", "--full-tree", treeish];
  const { stdout: tree } = await git("git", args, { ...options, encoding: "buffer", maxBuffer: 2 * maxSnapshot });
  const files = [];
  const snapshot = { version: 1, revision, files };
  let remaining = maxSnapshot - Buffer.byteLength(JSON.stringify(snapshot));
  const entries = [];
  for (const entry of treeFiles(tree, revision.length, sized)) {
    const { path, mode, objectId, size } = entry;
    if (sized && ((mode !== "100644" && mode !== "100755") || !Number.isSafeInteger(size) || size > maxFileBytes)) continue;
    const file = mode === "160000" ? { path, mode, objectId } : { path, mode, contentBase64: "" };
    remaining -= Buffer.byteLength(JSON.stringify(file)) + Number(files.length > 0);
    if (remaining < 0) throw new ReviewSnapshotTooLarge();
    entries.push(entry);
    files.push(file);
  }

  function* blobIds() {
    for (const { mode, objectId } of entries) {
      if (mode !== "160000") yield `${objectId}\n`;
    }
  }

  const batch = spawn("git", [...gitOptions, "cat-file", "--batch"], {
    ...options, stdio: ["pipe", "pipe", "ignore"],
  });
  batch.on("error", () => {});
  const exited = new Promise((resolve) => batch.once("close", (code) => resolve(code === 0)));
  const sent = pipeline(Readable.from(blobIds()), batch.stdin).then(() => true, () => false);
  const output = batchOutput(batch.stdout);
  try {
    for (const [index, { mode, objectId, size: expectedSize }] of entries.entries()) {
      if (mode === "160000") continue;
      const header = await output.header();
      const match = /^([0-9a-f]+) blob ([0-9]+)$/.exec(header);
      if (!match || match[1] !== objectId) throw new Error("A committed Git blob is unavailable for the review snapshot");
      const size = Number(match[2]);
      if (!Number.isSafeInteger(size) || (sized && size !== expectedSize)) throw new Error("Invalid committed Git blob size");
      remaining -= Math.ceil(size / 3) * 4;
      if (remaining < 0) throw new ReviewSnapshotTooLarge();
      files[index].contentBase64 = await output.blob(size);
    }
    if (!await output.done() || !await sent || !await exited) throw new Error("Incomplete Git blob batch");
  } finally {
    batch.kill();
    batch.stdout.destroy();
    await exited;
    await sent;
  }

  return Buffer.from(JSON.stringify(snapshot));
}
