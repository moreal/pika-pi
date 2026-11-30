import { openModelPipe } from "./model-pipe.mjs";
import { runProjectTurn } from "./project-turn.ts";

const pipe = await openModelPipe(process.stdin, process.stdout, { project: true });
try {
  const result = await runProjectTurn(pipe.projectRequest, pipe);
  process.stdout.write(JSON.stringify(result) + "\n");
} finally {
  pipe.close();
}
