#!@executable@ --experimental-import-meta-resolve
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { text } from "node:stream/consumers";
import { runDeviceReview, runDeviceReviewLead } from "@runtime@/device-review.ts";
import { runDeviceGroupPlan } from "@runtime@/group-plan.ts";
import { parseRequest, runSession } from "@runtime@/runtime.ts";
import { openModelPipe } from "@runtime@/model-pipe.mjs";

const profile = "@profile@";
const role = "@role@";
const sdkDir = "@runtime@/node_modules/@earendil-works/pi-coding-agent";

let code = "INVALID_REQUEST";
try {
  const output = await main();
  process.stdout.write(JSON.stringify(output) + "\n");
} catch (error) {
  process.stdout.write(JSON.stringify({
    version: 1,
    ok: false,
    error: { code, message: error instanceof Error ? error.message : String(error) },
  }) + "\n");
  process.exitCode = 1;
}

async function main() {
  const [flag, artifactPath, ...extra] = process.argv.slice(2);
  if (flag === "--device-review") {
    const staged = process.env.PIKA_SANDBOX_INPUT;
    if ((artifactPath !== undefined && artifactPath !== "--model-broker") || extra.length || !staged || !isAbsolute(staged)) {
      throw new Error("This Device invocation requires an absolute staged artifact");
    }
    code = "RUNTIME_ERROR";
    const artifact = await readFile(staged);
    const sourceSnapshot = process.env.PIKA_SANDBOX_SOURCE_SNAPSHOT;
    const pipe = artifactPath === "--model-broker" ? await openModelPipe() : undefined;
    try {
      if (role === "orchestrator" && JSON.parse(artifact)?.command === "implementation-group-plan") {
        if (sourceSnapshot !== undefined) throw new Error("Device group planning accepts no source snapshot");
        return await runDeviceGroupPlan(artifact, { sdkDir, modelPipe: pipe });
      }
      return await (role === "orchestrator"
        ? runDeviceReviewLead(artifact, sdkDir, pipe, sourceSnapshot)
        : runDeviceReview(artifact, profile, sdkDir, pipe, sourceSnapshot));
    } finally {
      pipe?.close();
    }
  }
  if (flag !== undefined && (flag !== "--artifact" || !artifactPath || !isAbsolute(artifactPath) || extra.length)) {
    throw new Error("Expected an optional --artifact followed by an absolute staged path");
  }
  const request = parseRequest(JSON.parse(await text(process.stdin)));
  if (request.role !== role || (role === "reviewer" && request.review?.profile !== profile)) {
    throw new Error(`This runtime only accepts the ${profile} profile`);
  }

  code = "RUNTIME_ERROR";
  return runSession(request, { artifactPath, sdkDir });
}
