set -eu

node=$1
git=$2
sqlite=$3
rustc=$4
export HOME=/work TMPDIR=/work LANG=C
cd /work

"$node" --input-type=module -e 'import assert from "node:assert/strict"; import {writeFile, readFile} from "node:fs/promises"; await writeFile("theme.css", "navy"); assert.equal(await readFile("theme.css", "utf8"), "navy");'
"$git" init -q
"$git" add theme.css
test "$("$git" show :theme.css)" = navy
test "$("$sqlite" fixture.sqlite "CREATE TABLE sample(color); INSERT INTO sample VALUES ('navy'); SELECT color FROM sample;")" = navy
printf 'pub fn answer() -> i64 { 42 }\n' | "$rustc" --edition=2024 --crate-type=lib --emit=obj -o build.o -
test -s build.o
