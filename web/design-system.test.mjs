import assert from "node:assert/strict";
import test from "node:test";
import { actionClass, actionSizes, actionVariants } from "./src/ui/action-model.ts";
import { badgeToneForPhase, badgeTones } from "./src/ui/badge-model.ts";
import { numericColumn, tableDensities, textColumn } from "./src/ui/table-model.ts";

test("the action system exposes one high, supporting, low, and destructive hierarchy", () => {
  assert.deepEqual(actionVariants, ["primary", "secondary", "tertiary", "danger"]);
  assert.deepEqual(actionSizes, ["medium", "large"]);
});

test("action classes preserve the design-system class and caller escape hatch", () => {
  assert.equal(actionClass(), "ui-action");
  assert.equal(actionClass("workspace-create-issue"), "ui-action workspace-create-issue");
});

test("badge tones encode every operational state without color-only meaning", () => {
  assert.deepEqual(badgeTones, ["neutral", "waiting", "info", "success", "danger"]);
  assert.equal(badgeToneForPhase("queued"), "waiting");
  assert.equal(badgeToneForPhase("todo"), "waiting");
  assert.equal(badgeToneForPhase("delegated"), "info");
  assert.equal(badgeToneForPhase("in_progress"), "info");
  assert.equal(badgeToneForPhase("completed"), "success");
  assert.equal(badgeToneForPhase("done"), "success");
  assert.equal(badgeToneForPhase("failed"), "danger");
  assert.equal(badgeToneForPhase("online"), "success");
  assert.equal(badgeToneForPhase("pending"), "waiting");
  assert.equal(badgeToneForPhase("awaiting_connection"), "waiting");
  assert.equal(badgeToneForPhase("disconnected"), "danger");
  assert.equal(badgeToneForPhase("revoked"), "danger");
  assert.equal(badgeToneForPhase("cancelled"), "neutral");
});

test("table columns own their alignment and density", () => {
  assert.deepEqual(tableDensities, ["middle", "high"]);
  assert.deepEqual(textColumn("Issue"), { label: "Issue", align: "start" });
  assert.deepEqual(numericColumn("Runs"), { label: "Runs", align: "end" });
});

test("formal primitives expose one finite visual vocabulary", async () => {
  const primitives = await import("./src/ui/primitive-model.ts").catch(() => undefined);
  assert.ok(primitives, "formal primitive model is missing");
  assert.deepEqual(primitives.textRoles, ["screen", "section", "body", "label", "meta", "code"]);
  assert.deepEqual(primitives.textTones, ["primary", "secondary", "brand", "critical"]);
  assert.deepEqual(primitives.surfaceRoles, ["canvas", "base", "subtle", "floating"]);
  assert.deepEqual(primitives.skeletonShapes, ["text", "circle", "block"]);
});

test("field IDs keep labels, descriptions, and errors connected", async () => {
  const primitives = await import("./src/ui/primitive-model.ts").catch(() => undefined);
  assert.ok(primitives, "formal primitive model is missing");
  assert.deepEqual(primitives.fieldIds("issue-title"), {
    control: "issue-title",
    label: "issue-title-label",
    description: "issue-title-description",
    error: "issue-title-error",
  });
});

test("busy actions reject activation without pretending content is unavailable", async () => {
  const primitives = await import("./src/ui/primitive-model.ts").catch(() => undefined);
  assert.ok(primitives, "formal primitive model is missing");
  assert.deepEqual(primitives.actionState({ disabled: false, busy: true }), {
    nativeDisabled: false,
    ariaDisabled: true,
    ariaBusy: true,
    acceptsActivation: false,
  });
  assert.deepEqual(primitives.actionState({ disabled: true, busy: false }), {
    nativeDisabled: true,
    ariaDisabled: true,
    ariaBusy: false,
    acceptsActivation: false,
  });
});
