import { Show } from "solid-js";
import { siApple, siLinux, siNixos, siNodedotjs, siNpm, siPostgresql, siRust } from "simple-icons";

type Brand = { name: string; path: string } | { name: "Pi"; glyph: "π" };

const icon = (name: string, source: { path: string }): Brand =>
  ({ name, path: source.path });

const node = icon("Node.js", siNodedotjs);
const apple = icon("macOS", siApple);
const linux = icon("Linux", siLinux);
const names = new Map<string, Brand>([
  ["node", node], ["nodejs", node],
  ["pi", { name: "Pi", glyph: "π" }],
  ["pisdk", { name: "Pi", glyph: "π" }],
  ["darwin", apple], ["macos", apple], ["linux", linux],
  ["nix", icon("Nix", siNixos)], ["nixos", icon("NixOS", siNixos)],
  ["npm", icon("npm", siNpm)], ["rust", icon("Rust", siRust)],
  ["postgresql", icon("PostgreSQL", siPostgresql)],
]);

export function resolveRuntimeLogo(value: string): Brand | undefined {
  const text = value.trim().toLowerCase();
  const platform = /^(?:aarch64|arm64|x86_64|amd64|i[3-6]86|riscv64|powerpc64le)-(?:unknown-)?(darwin|linux)(?:-(?:gnu|musl))?$/.exec(text)?.[1];
  if (platform) return names.get(platform);
  if (/^nodejs[_-]\d+(?:\.\d+)*$/.test(text)) return node;
  if (text === "@earendil-works/pi-coding-agent") return names.get("pisdk");
  return names.get(text.replace(/[ ._-]/g, ""));
}

export function RuntimeLogo(props: { name: string; value?: string }) {
  const brand = () => resolveRuntimeLogo(props.name) ?? (props.value ? resolveRuntimeLogo(props.value) : undefined);
  return (
    <Show when={brand()}>{(match) => {
      const current = match();
      return (
        <span class="runtime-logo" data-brand={current.name} aria-hidden="true">
          {"path" in current
            ? <svg viewBox="0 0 24 24"><path fill="currentColor" d={current.path} /></svg>
            : current.glyph}
        </span>
      );
    }}</Show>
  );
}
