// @effect-diagnostics-next-line nodeBuiltinImport:off - Model launches appending to the same quit file.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The E2E profile's quit file.
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

import { agentDesktopStart } from "./agent-desktop-quit.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

it("keeps the first failure and separates the old process from the next window wait", () => {
  const profile = temporaryUserData();
  try {
    const file = NodePath.join(profile, "e2e-restarts");
    const first = agentDesktopStart(profile, 1);
    const child = { exitCode: null as number | null, signalCode: null };
    first.child = child;
    first.phase = "close";
    NodeFS.appendFileSync(file, "quit ending the helpers\nquit lazurio-device writer ended\n");
    const failure = first.snapshot();
    child.exitCode = 0;
    NodeFS.appendFileSync(file, "quit finalizers ended\n");
    const next = agentDesktopStart(profile, 2, first);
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
  const run = agentDesktopStart(undefined, 1);
  const failure = run.failure(
    new Error("launch /private/path\n  - [pid=123][out] \u001b[32m" + line + "\u001b[0m\nsecret"),
  );
  assert.include(failure.message, "agent-desktop: launch failed");
  assert.include(failure.message, "lock=refused");
  assert.isFalse(/private|123|secret|\[out\]|already runs/u.test(failure.message));
  const other = agentDesktopStart(undefined, 2);
  assert.include(other.failure(new Error("unrelated " + line)).message, "lock=unobserved");
  other.phase = "first window";
  other.observe(line.slice(0, 20));
  other.observe(line.slice(20) + "\n");
  assert.include(other.snapshot(), "lock=refused");
});

it("does not claim another process's late steps while the previous exit is pending", () => {
  const profile = temporaryUserData();
  try {
    const first = agentDesktopStart(profile, 1);
    const child = { exitCode: null, signalCode: null as NodeJS.Signals | null };
    first.child = child;
    const second = agentDesktopStart(profile, 2, first);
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
