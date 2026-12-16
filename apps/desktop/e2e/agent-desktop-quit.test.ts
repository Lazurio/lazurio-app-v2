// @effect-diagnostics-next-line nodeBuiltinImport:off - Model launches appending to the same quit file.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The E2E profile's quit file.
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

import { agentDesktopStarts } from "./agent-desktop-quit.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

it("keeps the first failure and separates the old process from the next window wait", () => {
  const profile = temporaryUserData();
  try {
    const file = NodePath.join(profile, "e2e-restarts");
    const start = agentDesktopStarts(profile);
    const first = start();
    const child = { exitCode: null as number | null, signalCode: null };
    first.child = child;
    first.phase = "close";
    NodeFS.appendFileSync(file, "quit ending the helpers\nquit lazurio-device writer ended\n");
    const failure = first.snapshot();
    child.exitCode = 0;
    NodeFS.appendFileSync(file, "quit finalizers ended\n");
    const next = start(first);
    next.phase = "first window";
    NodeFS.appendFileSync(file, "quit ending the helpers /private\nquit unknown\nrestart secret\n");
    assert.include(failure, "generation=1 phase=close exit=pending");
    assert.include(failure, "quit lazurio-device writer ended");
    assert.notInclude(failure, "finalizers ended");
    assert.include(next.snapshot(), "generation=2 phase=first window exit=unknown");
    assert.include(next.snapshot(), "previous=1 exit=code 0");
    assert.include(next.snapshot(), "steps=none");
    assert.isFalse(/private|unknown\n|secret/u.test(next.snapshot()));
    NodeFS.appendFileSync(file, "quit lazurio-tailnet shutdown requested\n");
    assert.include(next.snapshot(), "steps=quit lazurio-tailnet shutdown requested");
    assert.notInclude(first.snapshot(), "tailnet");
  } finally {
    removeUserData(profile);
  }
});

it("accepts only the single-instance log and never forwards Playwright launch details", () => {
  const line = "[12:34:56.789] INFO (#1): the app already runs; its window shows";
  const start = agentDesktopStarts(undefined);
  const run = start();
  const failure = run.failure(
    new Error("launch /private/path\n  - [pid=123][out] \u001b[32m" + line + "\u001b[0m\nsecret"),
  );
  assert.include(failure.message, "agent-desktop: launch failed");
  assert.include(failure.message, "lock=refused");
  assert.isFalse(/private|123|secret|\[out\]|already runs/u.test(failure.message));
  const other = start();
  assert.include(other.failure(new Error("unrelated " + line)).message, "lock=unobserved");
  other.phase = "first window";
  other.observe(line.slice(0, 20));
  other.observe(line.slice(20) + "\n");
  assert.include(other.snapshot(), "lock=refused");
});

it("does not claim another process's late steps while the previous exit is pending", () => {
  const profile = temporaryUserData();
  try {
    const start = agentDesktopStarts(profile);
    const first = start();
    const child = { exitCode: null, signalCode: null as NodeJS.Signals | null };
    first.child = child;
    const second = start(first);
    NodeFS.appendFileSync(NodePath.join(profile, "e2e-restarts"), "quit finalizers ended\n");
    child.signalCode = "SIGTERM";
    const snapshot = second.snapshot();
    assert.include(snapshot, "previous=1 exit=signal");
    assert.include(snapshot, "steps=ambiguous");
    assert.notInclude(snapshot, "finalizers ended");
  } finally {
    removeUserData(profile);
  }
});

it("does not give a single write to two launches pending before Playwright attaches", () => {
  const profile = temporaryUserData();
  try {
    const start = agentDesktopStarts(profile);
    const first = start();
    first.child = { exitCode: 0, signalCode: null };
    const second = start(first);
    const third = start(first);
    second.child = { exitCode: null, signalCode: null };
    second.phase = "first window";
    NodeFS.appendFileSync(NodePath.join(profile, "e2e-restarts"), "quit ending the helpers\n");
    const refusal = third.failure(
      new Error("[12:34:56] INFO (#1): the app already runs; its window shows"),
    );
    assert.include(refusal.message, "lock=refused");
    for (const report of [second.snapshot(), refusal.message, third.snapshot()]) {
      assert.include(report, "steps=ambiguous");
      assert.notInclude(report, "quit ending the helpers");
    }
  } finally {
    removeUserData(profile);
  }
});

it("keeps a rejected launch without exit evidence among the possible writers", () => {
  const profile = temporaryUserData();
  try {
    const start = agentDesktopStarts(profile);
    const first = start();
    first.child = { exitCode: 0, signalCode: null };
    const refused = start(first);
    refused.failure(new Error("[12:34:56] INFO (#1): the app already runs; its window shows"));
    const next = start(first);
    next.child = { exitCode: 0, signalCode: null };
    NodeFS.appendFileSync(NodePath.join(profile, "e2e-restarts"), "quit finalizers ended\n");
    assert.include(next.snapshot(), "lock=unobserved steps=ambiguous");
    assert.notInclude(next.snapshot(), "finalizers ended");
    assert.notInclude(refused.snapshot(), "finalizers ended");
  } finally {
    removeUserData(profile);
  }
});

it("tracks the oldest writer past a middle exit and resumes only at a fresh boundary", () => {
  const profile = temporaryUserData();
  try {
    const start = agentDesktopStarts(profile);
    const file = NodePath.join(profile, "e2e-restarts");
    const first = start();
    const child = { exitCode: null, signalCode: null as NodeJS.Signals | null };
    first.child = child;
    const middle = start(first);
    middle.child = { exitCode: 0, signalCode: null };
    const next = start(middle);
    next.child = { exitCode: 0, signalCode: null };
    NodeFS.appendFileSync(file, "quit lazurio-tailnet reader ended\n");
    assert.include(next.snapshot(), "lock=unobserved steps=ambiguous");
    assert.notInclude(next.snapshot(), "reader ended");
    child.signalCode = "SIGTERM";
    const alone = start(next);
    alone.child = { exitCode: null, signalCode: null };
    NodeFS.appendFileSync(file, "quit lazurio-device writer ended\n");
    assert.include(
      alone.snapshot(),
      "generation=4 phase=launch exit=pending lock=unobserved steps=quit lazurio-device writer ended",
    );
    assert.notInclude(alone.snapshot(), "reader ended");
    assert.notInclude(next.snapshot(), "writer ended");
  } finally {
    removeUserData(profile);
  }
});

it("keeps unavailable steps distinct from an empty trace across launches", () => {
  const profile = temporaryUserData();
  try {
    const file = NodePath.join(profile, "e2e-restarts");
    NodeFS.writeFileSync(file, "");
    const start = agentDesktopStarts(profile);
    const first = start();
    first.child = { exitCode: 0, signalCode: null };
    assert.isTrue(first.snapshot().endsWith("steps=none"));
    // The launch mark succeeded, but the file is unreadable at reporting time.
    NodeFS.unlinkSync(file);
    NodeFS.mkdirSync(file);
    const failure = first.failure(new Error("private-fixture")).message;
    assert.isFalse(failure.includes(profile) || failure.includes("private-fixture"));
    assert.isTrue(failure.endsWith("steps=unavailable"));
    const next = start(first);
    NodeFS.rmdirSync(file);
    assert.isTrue(
      next.snapshot().endsWith("previous=1 exit=code 0 lock=unobserved steps=unavailable"),
    );
  } finally {
    removeUserData(profile);
  }
});
