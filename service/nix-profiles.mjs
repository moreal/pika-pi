import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [orchestrator, correctness, tests] = process.argv.slice(2);
const roots = { orchestrator, correctness, tests };
const launcher = fileURLToPath(new URL("../sandbox/launch.mjs", import.meta.url));
const bridge = fileURLToPath(new URL("../hatchet/review-bridge.cjs", import.meta.url));
const storePath = /^\/nix\/store\/[^/]+$/;
const profiles = {};
const profileDetails = [];
for (const [name, path] of Object.entries(roots)) {
  if (!path) throw new Error("usage: node service/nix-profiles.mjs ORCHESTRATOR CORRECTNESS TESTS");
  const root = realpathSync(path);
  if (!storePath.test(root)) throw new Error(`Expected a Nix store output for ${name}`);
  const manifest = JSON.parse(readFileSync(join(root, "share/pika-pi/runtime.json"), "utf8"));
  const role = name === "orchestrator" ? name : "reviewer";
  if (manifest.version !== 1 || manifest.profile !== name || manifest.role !== role ||
      !Array.isArray(manifest.args) || !manifest.args.every((arg) => typeof arg === "string")) {
    throw new Error(`Invalid runtime manifest for ${name}`);
  }
  const closure = execFileSync("nix", ["path-info", "--recursive", root], { encoding: "utf8" }).trim().split("\n");
  if (!closure.includes(root) || !closure.every((path) => storePath.test(path)) ||
      !closure.some((path) => manifest.executable.startsWith(path + "/")) || !closure.includes(manifest.runtime)) {
    throw new Error(`Invalid Nix store closure for ${name}`);
  }
  const allow = closure.flatMap((path) => [statSync(path).isDirectory() ? "--runtime-dir" : "--runtime-file", path]);
  profileDetails.push({
    id: name, role, storePath: root, skills: manifest.skills, tools: manifest.tools,
    description: manifest.description, definitionPath: manifest.definitionPath, definitionSource: manifest.definitionSource,
    nodeVersion: manifest.nodeVersion, piSdkVersion: manifest.piSdkVersion, system: manifest.system,
    flakeSource: manifest.flakeSource, flakeLockSource: manifest.flakeLockSource,
    sessionTools: manifest.sessionTools, reviewTools: manifest.reviewTools,
    closure,
  });
  profiles[name] = [process.execPath, launcher, ...allow, "--", manifest.executable, ...manifest.args];
}
console.log(JSON.stringify({ profiles, profileDetails, hatchet: [process.execPath, bridge] }));
