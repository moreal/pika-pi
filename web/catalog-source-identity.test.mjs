import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("product routes and catalog stories import the same screen and pattern modules", async () => {
  const [app, devices, issueList, implementation, session, review, issueStory, deviceStory] = await Promise.all([
    source("src/central-app.tsx"),
    source("src/central-devices.tsx"),
    source("src/project-issue-list.tsx"),
    source("src/implementation-conversation.tsx"),
    source("src/session-detail.tsx"),
    source("src/review-run.tsx"),
    source("src/screens/issue-collection-screen.stories.tsx"),
    source("src/screens/device-worker-screen.stories.tsx"),
  ]);

  assert.match(app, /from "\.\/patterns\/app-shell"/);
  assert.match(app, /from "\.\/screens\/login-screen"/);
  assert.match(app, /from "\.\/screens\/issue-collection-screen"/);
  assert.match(app, /from "\.\/screens\/issue-detail-screen"/);
  assert.match(devices, /from "\.\/screens\/device-worker-screen"/);
  assert.match(issueList, /from "\.\/patterns\/issue-row"/);
  assert.match(implementation, /from "\.\/patterns\/conversation"/);
  assert.match(implementation, /from "\.\/patterns\/review-timeline"/);
  assert.match(session, /from "\.\/patterns\/tool-call"/);
  assert.match(review, /from "\.\/patterns\/diff"/);
  assert.match(issueStory, /from "\.\/issue-collection-screen"/);
  assert.match(deviceStory, /from "\.\/device-worker-screen"/);
});

test("product and Storybook load one token and component stylesheet graph", async () => {
  const [productEntry, preview, styles, theme] = await Promise.all([
    source("src/central-app.tsx"),
    source(".storybook/preview.tsx"),
    source("src/styles.css"),
    source("src/theme.css"),
  ]);

  assert.match(productEntry, /import "\.\/styles\.css"/);
  assert.match(preview, /import "\.\.\/src\/styles\.css"/);
  assert.match(styles, /@import "\.\/theme\.css"/);
  assert.match(theme, /@import "\.\/design-tokens\.css"/);
  assert.match(styles, /@layer legacy, design-system/);
  assert.match(styles, /@import "\.\/ui\/component-tokens\.css" layer\(design-system\)/);
  assert.match(styles, /@import "\.\/ui\/primitives\.css" layer\(design-system\)/);
  assert.match(styles, /@import "\.\/patterns\/patterns\.css" layer\(design-system\)/);
  assert.match(styles, /@import "\.\/screens\/screens\.css" layer\(design-system\)/);
});

test("the Nix catalog package builds Storybook from the same web source tree", async () => {
  const flake = await source("../flake.nix");
  assert.match(flake, /designCatalog = pkgs\.stdenvNoCC\.mkDerivation/);
  assert.match(flake, /\.\/web\/src \.\/web\/\.storybook \.\/web\/index\.html/);
  assert.match(flake, /\.\/web\/src \.\/web\/\.storybook/);
  assert.match(flake, /yarn build-storybook/);
  assert.match(flake, /design-catalog = designCatalog/);
});

test("browser entrypoints expose scheme-specific chrome colors without disabling zoom", async () => {
  for (const path of ["index.html", "central.html"]) {
    const html = await source(path);
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">/);
    assert.match(html, /<meta name="theme-color" media="\(prefers-color-scheme: light\)" content="#fbfaf8">/);
    assert.match(html, /<meta name="theme-color" media="\(prefers-color-scheme: dark\)" content="#030202">/);
    assert.doesNotMatch(html, /user-scalable=no|maximum-scale=1/);
  }
});
