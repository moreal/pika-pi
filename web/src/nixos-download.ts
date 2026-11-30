import { downloadText } from "./text-download";

export function nixString(value: string): string {
  return JSON.stringify(value).replaceAll("${", () => "\\${");
}

export function downloadNixModule(filename: string, source: string) {
  downloadText(filename, source);
}
