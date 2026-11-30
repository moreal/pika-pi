#!/usr/bin/env bash
set -euo pipefail

flake=$(cd "${1:-.}" && pwd -P)
system=${2:-x86_64-linux}
source_path=$(PIKA_TEST_CENTRAL_SOURCE="git+file://$flake" nix eval --impure --raw \
  --expr '(builtins.getFlake (builtins.getEnv "PIKA_TEST_CENTRAL_SOURCE")).outPath')
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/source"
cp -R "$source_path/." "$scratch/source/"
chmod -R u+w "$scratch/source"
web_file="$scratch/source/web/central.html"
rust_file="$scratch/source/central/src/main.rs"
cp "$web_file" "$scratch/central.html"

fingerprints() {
  nix eval --no-write-lock-file --raw "path:$scratch/source#packages.$system" \
    --apply 'p: builtins.concatStringsSep " " [ p.central.unwrapped.drvPath p.web.drvPath p.central.drvPath ]'
}

baseline=$(fingerprints)
read -r binary web wrapper <<< "$baseline"
printf '\n' >> "$web_file"
web_edit=$(fingerprints)
read -r web_binary web_assets web_wrapper <<< "$web_edit"
test "$binary" = "$web_binary"
test "$web" != "$web_assets"
test "$wrapper" != "$web_wrapper"

cp "$scratch/central.html" "$web_file"
printf '\n' >> "$rust_file"
rust_edit=$(fingerprints)
read -r rust_binary rust_web rust_wrapper <<< "$rust_edit"
test "$binary" != "$rust_binary"
test "$web" = "$rust_web"
test "$wrapper" != "$rust_wrapper"

printf '%s\n' 'Central reuses the Rust build for web-only edits and the web build for Rust-only edits.'
