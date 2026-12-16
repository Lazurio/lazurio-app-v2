// @effect-diagnostics-next-line nodeBuiltinImport:off - A ChildProcess event source without spawning a process.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Model the public stream close events.
import * as NodeStream from "node:stream";

import { afterEach, assert, it, vi } from "@effect/vitest";

import { observeClose } from "./native-chat-close.ts";
import { closeOrTell, quitReport } from "./quit-state.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const fixture = () => {
  const stdout = new NodeStream.PassThrough();
  const pipe = new NodeStream.PassThrough();
  const child = new NodeChildProcess.ChildProcess();
  Object.assign(child, {
    stdout,
    stderr: null,
    stdio: [null, stdout, null, null, pipe],
  });
  return { child, stdout, pipe };
};

it("distinguishes an earlier exit and closed stream from absent and unobserved events", () => {
  const { child, stdout, pipe } = fixture();
  Object.assign(child, { exitCode: 0, pid: 987654 });
  Object.defineProperty(stdout, "closed", { value: true });
  const finish = observeClose(child, () => 10);
  const trace = finish("resolved");
  assert.include(trace, "exit=already-exited close=unobserved stdout=already-closed");
  assert.include(trace, "stderr=absent pipe3=absent pipe4=unobserved");
  assert.strictEqual(child.listenerCount("close") + pipe.listenerCount("close"), 0);
  const family = { tree: "987654 42 S 00:01 app\n456 987654 S 00:01 child", descendants: [456] };
  const report = quitReport(child, undefined, [], 0, family, undefined, trace);
  assert.isFalse(/987654|456|42/u.test(report));
  assert.include(report, "S 00:01 child");
  assert.include(quitReport(child, undefined, [], 0, family), family.tree);
});

it("freezes an exit with a pending pipe before cleanup and ignores a late resolution", async () => {
  vi.useFakeTimers();
  const { child, stdout, pipe } = fixture();
  const existing = vi.fn();
  child.on("exit", existing);
  const writes: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    writes.push(String(chunk));
    return true;
  });
  const done = Promise.withResolvers<void>();
  let time = 0;
  const finish = observeClose(child, () => time);
  assert.strictEqual(child.listeners("exit")[0], existing);
  assert.strictEqual(pipe.listenerCount("data"), 0);
  assert.isNull(pipe.readableFlowing);
  const result = closeOrTell(
    { close: () => done.promise },
    {
      name: "test",
      child,
      userData: undefined,
      output: [],
      within: 20_000,
      closeTrace: finish,
    },
  ).catch((error: unknown) => (error instanceof Error ? error.message : "unknown"));
  time = 10;
  Object.assign(child, { signalCode: "SIGKILL", pid: 987654 });
  child.emit("exit", null, "SIGKILL");
  stdout.emit("close");
  time = 20_000;
  await vi.advanceTimersByTimeAsync(20_000);
  assert.strictEqual(await result, "test: app.close() did not end within 20000 ms");
  const report = writes.join("");
  assert.isTrue(
    report.includes("elapsed=20000ms promise=pending exit=observed-10ms close=unobserved"),
  );
  assert.isTrue(report.includes("stdout=observed-10ms") && report.includes("pipe4=unobserved"));
  assert.isTrue(report.includes("signal SIGKILL"));
  assert.isFalse(report.includes("987654"));
  assert.strictEqual(child.listenerCount("exit"), 1);
  assert.strictEqual(
    child.listenerCount("close") + pipe.listenerCount("close") + stdout.listenerCount("close"),
    0,
  );
  assert.strictEqual(vi.getTimerCount(), 0);
  pipe.emit("close");
  child.emit("close", null, "SIGKILL");
  done.resolve();
  await done.promise;
  assert.isTrue(report.includes(finish("resolved")));
  assert.strictEqual(writes.length, 1);
  child.off("exit", existing);
});

it.each(["throw", "reject"])(
  "keeps a direct close failure and cleanup without a clock (%s)",
  async (mode) => {
    const { child, pipe } = fixture();
    const order: string[] = [];
    vi.spyOn(child, "kill").mockImplementation((signal) => {
      order.push(signal === "SIGKILL" ? "kill" : "unexpected");
      return true;
    });
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      order.push("report");
      return true;
    });
    const finish = observeClose(child, () => {
      throw new Error("private-fixture");
    });
    const result = await closeOrTell(
      {
        close: () => {
          pipe.emit("close");
          if (mode === "throw") throw new Error("private-fixture");
          return Promise.reject(new Error("private-fixture"));
        },
      },
      {
        name: "test",
        child,
        userData: undefined,
        output: ["private-fixture"],
        closeTrace: finish,
        onReported: () => order.push("reported"),
      },
    ).catch((error: unknown) => (error instanceof Error ? error.message : "unknown"));
    assert.strictEqual(result, "test: app.close() failed");
    assert.deepStrictEqual(order, ["report", "reported", "kill"]);
    const report = writes.join("");
    assert.isFalse(/private-fixture|987654/u.test(report));
    assert.isTrue(
      report.includes("elapsed=unknown promise=rejected") &&
        report.includes("pipe4=observed-unknown"),
    );
    assert.strictEqual(child.listenerCount("exit") + child.listenerCount("close"), 0);
  },
);
