// @effect-diagnostics-next-line nodeBuiltinImport:off - A ChildProcess event source without a running process.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The temporary quit trace and profile.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The fixture's trace file.
import * as NodePath from "node:path";

import { afterEach, assert, it, vi } from "@effect/vitest";

import { finishFirstRun } from "./first-run-quit.ts";
import { temporaryUserData } from "./user-data.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const fixture = () => {
  const profile = temporaryUserData();
  const child = new NodeChildProcess.ChildProcess();
  Object.assign(child, { stdio: [] });
  const kill = vi.spyOn(child, "kill").mockImplementation(() => {
    child.emit("exit", null, "SIGKILL");
    return true;
  });
  const output = { count: () => 1, dispose: vi.fn() };
  const writes: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    writes.push(String(chunk));
    return true;
  });
  const deadlines: AbortController[] = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  return { profile, child, kill, output, writes, deadlines };
};

it("removes the profile after a normal close without reporting or killing", async () => {
  const { child, kill, output, profile, writes } = fixture();
  await finishFirstRun({ process: () => child, close: async () => {} }, profile, output, undefined);
  assert.isFalse(NodeFS.existsSync(profile));
  assert.strictEqual(output.dispose.mock.calls.length, 1);
  assert.strictEqual(writes.length, 0);
  assert.strictEqual(kill.mock.calls.length, 0);
  assert.strictEqual(child.listenerCount("exit") + child.listenerCount("close"), 0);
});

it("keeps the first failure through a rejected close and an exit deadline", async () => {
  const { child, kill, output, profile, writes, deadlines } = fixture();
  NodeFS.writeFileSync(
    NodePath.join(profile, "e2e-restarts"),
    "private-value\nquit ending the helpers\n",
  );
  const stopping = Promise.withResolvers<void>();
  kill.mockImplementation(() => {
    stopping.resolve();
    return true;
  });
  const close = () => Promise.reject(new Error("Electron shutdown timed out"));
  const result = finishFirstRun(
    { process: () => child, close },
    profile,
    output,
    "double submit result",
  );
  await stopping.promise;
  deadlines[1]?.abort();
  const message = await result.catch((error: Error) => error.message);
  assert.isTrue(
    String(message).startsWith(
      "First run: failed at double submit result; Electron shutdown rejected",
    ),
  );
  assert.isTrue(String(message).includes("process exit timed out; handoffs=1"));
  assert.isTrue(writes[0]?.includes("double submit result"));
  assert.isTrue(writes[1]?.includes("process=running, last=quit ending the helpers"));
  assert.isFalse([message, ...writes].join("").includes("private-value"));
  assert.isFalse([message, ...writes].join("").includes(profile));
  assert.deepStrictEqual(kill.mock.calls, [["SIGKILL"]]);
  assert.strictEqual(child.listenerCount("exit"), 0);
  assert.deepStrictEqual(vi.mocked(AbortSignal.timeout).mock.calls, [[10_000], [10_000]]);
});

it("captures an exit before the close deadline and ignores late settlement", async () => {
  const { child, kill, output, profile, writes, deadlines } = fixture();
  const late = Promise.withResolvers<void>();
  const result = finishFirstRun(
    { process: () => child, close: () => late.promise },
    profile,
    output,
    undefined,
  );
  Object.assign(child, { exitCode: 0 });
  child.emit("exit", 0, null);
  deadlines[0]?.abort();
  const message = await result.catch((error: Error) => error.message);
  assert.isTrue(String(message).includes("Electron shutdown pending, process=exited"));
  assert.isTrue(String(message).includes("promise=pending exit=observed-"));
  assert.strictEqual(kill.mock.calls.length, 0);
  assert.strictEqual(child.listenerCount("close"), 0);
  late.resolve();
  await late.promise;
  assert.strictEqual(writes.length, 1);
});

it("still attempts shutdown and profile removal after an output error", async () => {
  const { child, kill, output, profile } = fixture();
  output.dispose.mockImplementation(() => {
    throw new Error("private-value");
  });
  const close = () => {
    throw new Error("private-value");
  };
  const result = await finishFirstRun(
    { process: () => child, close },
    profile,
    output,
    "status column",
  ).catch((error: Error) => error.message);
  assert.isTrue(
    String(result).includes(
      "failed at status column; output cleanup failed; Electron shutdown rejected",
    ),
  );
  assert.isFalse(String(result).includes("private-value"));
  assert.strictEqual(kill.mock.calls.length, 1);
  assert.isFalse(NodeFS.existsSync(profile));
});
