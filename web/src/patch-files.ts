const gitHeader = /^diff --git (.+)$/gm;
const pathEscapes: Readonly<Record<string, string>> = {
  a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r",
};

function gitPath(value: string) {
  if (!value.startsWith('"')) return value;
  return value.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\[abtnvfr\\"]/g, (escaped) => {
    if (escaped.length === 2) return pathEscapes[escaped[1]] ?? escaped[1];
    const bytes = escaped.split("\\").slice(1).map((byte) => Number.parseInt(byte, 8));
    return new TextDecoder().decode(Uint8Array.from(bytes));
  });
}

function headerPath(metadata: string, pattern: RegExp) {
  const path = pattern.exec(metadata)?.[1]?.split("\t", 1)[0];
  return path && path !== "/dev/null" ? gitPath(path).replace(/^[ab]\//, "") : undefined;
}

function filePath(metadata: string, header: string, oldPath?: string, newPath?: string) {
  const destination = /^(?:rename|copy) to (.+)$/m.exec(metadata)?.[1];
  if (destination) return gitPath(destination);
  const side = newPath ?? oldPath;
  if (side) return side;

  const quoted = /^(?:"(?:[^"\\]|\\.)+"|a\/.+?) ("(?:[^"\\]|\\.)+")$/.exec(header)?.[1];
  if (quoted) return gitPath(quoted).replace(/^b\//, "");

  const breaks = [...header.matchAll(/ b\//g)];
  const same = breaks.find(({ index }) => header.slice(2, index) === header.slice(index + 3));
  const boundary = same ?? breaks.at(0);
  return boundary ? header.slice(boundary.index + 3) : header;
}

export function patchFiles(source: string) {
  const headers = [...source.matchAll(gitHeader)];
  return headers.map((match, index) => {
    const part = source.slice(match.index, headers[index + 1]?.index);
    const metadata = part.split(/^@@|^GIT binary patch$/m, 1)[0];
    const oldPath = headerPath(metadata, /^--- (.+)$/m);
    const newPath = headerPath(metadata, /^\+\+\+ (.+)$/m);
    return { path: filePath(metadata, match[1], oldPath, newPath), oldPath, newPath, source: part };
  });
}

export type PatchCitation = { file: string; line: number; excerpt: string };
type PatchFile = ReturnType<typeof patchFiles>[number];

export function matchesPatchCitation(file: PatchFile, line: PatchLine, citation: PatchCitation) {
  const locationMatches = (line.kind === "added" && file.newPath === citation.file && line.newLine === citation.line) ||
    (line.kind === "removed" && file.oldPath === citation.file && line.oldLine === citation.line);
  return locationMatches && Boolean(citation.excerpt.trim()) && line.text.slice(1).includes(citation.excerpt);
}

type PatchLine = {
  text: string;
  kind: "metadata" | "hunk" | "context" | "added" | "removed";
  oldLine?: number;
  newLine?: number;
};

export function patchLines(source: string) {
  const lines = source.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  let additions = 0;
  let deletions = 0;
  const rows = lines.map((text): PatchLine => {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      oldLine = Number(hunk[1]);
      oldRemaining = Number(hunk[2] ?? 1);
      newLine = Number(hunk[3]);
      newRemaining = Number(hunk[4] ?? 1);
      return { text, kind: "hunk" };
    }
    if (text.startsWith("+") && newRemaining > 0) {
      newRemaining--;
      additions++;
      return { text, kind: "added", newLine: newLine++ };
    }
    if (text.startsWith("-") && oldRemaining > 0) {
      oldRemaining--;
      deletions++;
      return { text, kind: "removed", oldLine: oldLine++ };
    }
    if (text.startsWith(" ") && oldRemaining > 0 && newRemaining > 0) {
      oldRemaining--;
      newRemaining--;
      return { text, kind: "context", oldLine: oldLine++, newLine: newLine++ };
    }
    return { text, kind: "metadata" };
  });
  return { rows, additions, deletions };
}
