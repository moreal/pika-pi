import assert from "node:assert/strict";
import test from "node:test";

test("login screen exposes only valid provider combinations", async () => {
  const screens = await import("./src/screens/screen-model.ts").catch(() => undefined);
  assert.ok(screens, "screen state model is missing");
  assert.deepEqual(screens.loginMethods({ oidc: true, token: true }), ["oidc", "token"]);
  assert.deepEqual(screens.loginMethods({ oidc: false, token: true }), ["token"]);
  assert.deepEqual(screens.loginMethods(undefined), []);
});

test("issue collection state keeps stale rows visible on refresh failure", async () => {
  const screens = await import("./src/screens/screen-model.ts").catch(() => undefined);
  assert.ok(screens, "screen state model is missing");
  assert.deepEqual(screens.issueCollectionState({ loading: true, rows: 0 }), { kind: "loading" });
  assert.deepEqual(screens.issueCollectionState({ loading: false, rows: 0, filtered: true }), { kind: "empty", label: "No matching issues" });
  assert.deepEqual(screens.issueCollectionState({ loading: false, rows: 3, error: "Refresh failed" }), { kind: "error", label: "Refresh failed", stale: true });
});

test("worker identity includes its Device boundary", async () => {
  const screens = await import("./src/screens/screen-model.ts").catch(() => undefined);
  assert.ok(screens, "screen state model is missing");
  assert.equal(screens.workerIdentity("device-a", "worker-01"), "device-a:worker-01");
  assert.notEqual(screens.workerIdentity("device-a", "worker-01"), screens.workerIdentity("device-b", "worker-01"));
});
