import { text } from "node:stream/consumers";
import { isAbsolute } from "node:path";
import { parseRequest, runSession } from "./runtime.ts";

let errorCode = "INVALID_REQUEST";
try {
  const options: { sdkDir?: string; artifactPath?: string } = {};
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const path = args[index + 1];
    if (!path || !isAbsolute(path)) throw new Error(`Expected an absolute path for ${flag}`);
    if (flag === "--sdk-dir" && options.sdkDir === undefined) {
      options.sdkDir = path;
    } else if (flag === "--artifact" && options.artifactPath === undefined) {
      options.artifactPath = path;
    } else {
      throw new Error(`Unexpected option ${flag}`);
    }
  }
  const request = parseRequest(JSON.parse(await text(process.stdin)));
  errorCode = "RUNTIME_ERROR";
  console.log(JSON.stringify(await runSession(request, options)));
} catch (error) {
  console.log(JSON.stringify({
    version: 1,
    ok: false,
    error: { code: errorCode, message: error instanceof Error ? error.message : String(error) },
  }));
  process.exitCode = 1;
}
