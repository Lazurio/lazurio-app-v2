// The quit's steps of one launch apart from an earlier launch's with the same data (#26): a later
// quit that stops before its first step must not show the earlier, finished quit's steps.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test writes a steps file as the app does.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test's data folder on disk.
import * as NodePath from "node:path";

import { afterEach, assert, describe, it, vi } from "@effect/vitest";

import { observeDeviceWait } from "../src/main/E2eDeviceWait.ts";
import {
  closeOrTell,
  processTree,
  quitOutput,
  quitReport,
  quitSteps,
  quitStepsMark,
  withinStage,
} from "./quit-state.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the quit's steps in e2e diagnostics", () => {
  it("reports helper roles and a held quit without paths or sign-in output", () => {
    const { tree, descendants } = processTree(
      80,
      [
        "  83 81 S 00:01 /Users/fixture/Private Child",
        "  80 1 S+ 00:03 /Users/fixture/Electron",
        "  81 80 S 00:02 /Users/fixture/lazurio-tailnet",
        "  82 80 S 00:02 lazurio-device",
        "  84 1 S 00:01 unrelated",
      ].join("\n"),
    );
    assert.deepStrictEqual(tree.split("\n"), [
      "83 81 S 00:01 child",
      "80 1 S+ 00:03 app",
      "81 80 S 00:02 lazurio-tailnet",
      "82 80 S 00:02 lazurio-device",
    ]);
    assert.deepStrictEqual(descendants, [83, 81, 82]);
    const browser = "lazurio-app-e2e system-browser https://example.invalid/?code=fixture\n";
    assert.strictEqual(quitOutput([browser]), "");
    assert.strictEqual(
      quitOutput([browser, "lazurio-app-e2e quit-", "held\n"]),
      "stdout observed quit-held\n",
    );
  });

  it("distinguishes an unavailable process listing from a successful one with no matches", () => {
    const report = (available: boolean) =>
      quitReport(undefined, undefined, [], 0, processTree(80, "84 1 S 00:01 unrelated", available));
    assert.include(report(false), "(process listing unavailable)");
    assert.include(report(true), "(no matching processes)");
    assert.include(quitReport(undefined, undefined, []), "(process listing not requested)");
  });

  it("keeps only complete, fixed helper wait steps of this launch", () => {
    const userData = temporaryUserData();
    try {
      const file = NodePath.join(userData, "e2e-restarts");
      NodeFS.appendFileSync(file, "quit lazurio-device stop work completed\n");
      const mark = quitStepsMark(userData);
      const steps = [
        "quit lazurio-tailnet stop sleep called",
        "quit lazurio-tailnet stop sleep completed",
        "quit lazurio-tailnet stop work interrupted",
        "quit lazurio-device stop work failed",
        "quit lazurio-device stop sleep interrupted",
      ];
      NodeFS.appendFileSync(
        file,
        [
          ...steps,
          "quit lazurio-other stop work completed",
          "quit lazurio-device stop sleep called extra",
          "quit lazurio-tailnet stop work called",
          "quit lazurio-device stop sleep completed",
        ].join("\n"),
      );
      assert.strictEqual(
        quitSteps(userData, mark),
        "(since this launch)\n" + steps.join("\n") + "\n",
      );
    } finally {
      removeUserData(userData);
    }
  });

  it("shows only the current launch's steps, none when its quit stopped before the first", () => {
    const userData = temporaryUserData();
    try {
      const file = NodePath.join(userData, "e2e-restarts");
      assert.strictEqual(quitStepsMark(userData), 0);
      assert.strictEqual(quitSteps(userData), "(no quit step written of this data)\n");
      // The first launch quits to its end.
      NodeFS.appendFileSync(file, "quit before-quit end-program\nquit finalizers ended\n");
      // The second launch starts with the same data and its quit stops before its first step.
      const mark = quitStepsMark(userData);
      assert.isAbove(mark, 0);
      const stopped = quitSteps(userData, mark);
      assert.strictEqual(stopped, "(no quit step written since this launch)\n");
      assert.notInclude(stopped, "finalizers ended");
      // Once it writes a step, only that step shows.
      NodeFS.appendFileSync(file, "quit before-quit wait\n");
      assert.strictEqual(quitSteps(userData, mark), "(since this launch)\nquit before-quit wait\n");
      // Without a mark the whole file shows, as for a data folder with one launch.
      assert.include(quitSteps(userData), "quit finalizers ended");
    } finally {
      removeUserData(userData);
    }
  });

  it("fails a stalled stage with its own label whether its check hangs or never settles", async () => {
    vi.useFakeTimers();
    const stalledAsk = withinStage(
      "quit-native-chat",
      "waiting for the top bar and Chat's page",
      5_000,
      () => new Promise<boolean | undefined>(() => undefined),
    );
    const stalledOutcome = stalledAsk.then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    assert.strictEqual(
      await stalledOutcome,
      "quit-native-chat: waiting for the top bar and Chat's page did not end within 5000 ms",
    );

    let checks = 0;
    const unsettled = withinStage(
      "quit-native-chat",
      "waiting for Agent Desktop's window",
      1_000,
      async () => {
        checks += 1;
        vi.advanceTimersByTime(500);
        return undefined;
      },
    );
    const unsettledOutcome = unsettled.then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    assert.strictEqual(
      await unsettledOutcome,
      "quit-native-chat: waiting for Agent Desktop's window did not end within 1000 ms",
    );
    assert.isAtLeast(checks, 2);

    const ready = await withinStage("quit-native-chat", "opening Agent Desktop", 1_000, async () =>
      checks > 0 ? "clicked" : undefined,
    );
    assert.strictEqual(ready, "clicked");
  });

  it("does not mark a close as reported if writing the report fails", async () => {
    const onReported = vi.fn();
    vi.spyOn(process.stderr, "write").mockImplementation(() => {
      throw new Error("could not write report");
    });
    const result = await closeOrTell(
      {
        close: async () => {
          throw new Error("rejected");
        },
      },
      { name: "test", child: undefined, userData: undefined, output: [], onReported },
    ).then(
      () => "success",
      (error: unknown) => (error instanceof Error ? error.message : "unknown failure"),
    );
    assert.strictEqual(result, "could not write report");
    assert.strictEqual(onReported.mock.calls.length, 0);
  });

  it.each(["rejected", "timed out", "closed"])(
    "reports a close exactly once on failure, after writing safe diagnostics (%s)",
    async (outcome) => {
      vi.useFakeTimers();
      const writes: string[] = [];
      vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        writes.push(String(chunk));
        return true;
      });
      const reports: number[] = [];
      const close = vi.fn(async () => {
        if (outcome === "rejected") throw new Error("private-fixture");
        if (outcome === "timed out") await new Promise<void>(() => undefined);
      });
      const result = closeOrTell(
        { close },
        {
          name: "quit-native-chat (closing the app)",
          child: undefined,
          userData: undefined,
          output: [
            "lazurio-app-e2e system-browser private-fixture\n",
            "lazurio-app-e2e quit-",
            "held\n",
          ],
          within: 20_000,
          onReported: () => reports.push(writes.length),
        },
      ).then(
        () => "success",
        (error: unknown) => (error instanceof Error ? error.message : "unknown failure"),
      );
      await vi.advanceTimersByTimeAsync(20_000);
      const message = await result;
      assert.strictEqual(close.mock.calls.length, 1);
      assert.strictEqual(vi.getTimerCount(), 0);
      if (outcome === "closed") {
        assert.strictEqual(message, "success");
        assert.strictEqual(writes.length, 0);
        assert.strictEqual(reports.length, 0);
        return;
      }
      const reason = outcome === "rejected" ? "failed" : "did not end within 20000 ms";
      assert.isFalse(message.includes("private-fixture"));
      assert.strictEqual(message, `quit-native-chat (closing the app): app.close() ${reason}`);
      assert.deepStrictEqual(reports, [1]);
      const report = writes.join("");
      assert.isFalse(report.includes("private-fixture"));
      assert.strictEqual(report.split("its processes:").length, 2);
      assert.isTrue(report.includes("quit steps:"));
      assert.isFalse(report.includes("last step"));
      assert.isTrue(report.includes("stdout observed quit-held"));
    },
  );
});

it.each([1000, 19000])(
  "dates only the last complete fixed step of this launch at +%i ms",
  async (at) => {
    vi.useFakeTimers();
    const userData = temporaryUserData();
    try {
      const file = NodePath.join(userData, "e2e-restarts");
      NodeFS.writeFileSync(file, "quit finalizers ended\n");
      const since = quitStepsMark(userData);
      const writes: string[] = [];
      vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        writes.push(String(chunk));
        return true;
      });
      const closeStarted = Date.UTC(2026, 0, 1);
      vi.setSystemTime(closeStarted);
      const result = closeOrTell(
        { close: () => new Promise<void>(() => undefined) },
        {
          name: "test",
          child: undefined,
          userData,
          since,
          output: ["private-fixture"],
          within: 20_000,
          timeLastStep: true,
        },
      ).catch((error: unknown) => (error instanceof Error ? error.message : "unknown"));
      await vi.advanceTimersByTimeAsync(at);
      NodeFS.appendFileSync(file, "quit private-fixture\nquit lazurio-device stop wait started\n");
      const written = (closeStarted + at) / 1000;
      NodeFS.utimesSync(file, written, written);
      await vi.advanceTimersByTimeAsync(20_000 - at);
      assert.strictEqual(await result, "test: app.close() did not end within 20000 ms");
      const report = writes.join("");
      assert.isFalse(/private-fixture|finalizers ended|2026|17672256/u.test(report));
      assert.isTrue(report.includes("quit lazurio-device stop wait started"));
      assert.isTrue(report.includes(`last step at +${at} ms, age ${20_000 - at} ms`));
      assert.strictEqual(vi.getTimerCount(), 0);
    } finally {
      removeUserData(userData);
    }
  },
);

it("never dates a previous step from a missing, partial or unrelated final write", () => {
  const userData = temporaryUserData();
  try {
    const file = NodePath.join(userData, "e2e-restarts");
    const started = Date.UTC(2026, 0, 1);
    vi.useFakeTimers();
    vi.setSystemTime(started + 10_000);
    const unknown = (since = 0) => {
      const report = quitSteps(userData, since, started);
      assert.isTrue(report.includes("last step timing unavailable"));
      assert.isFalse(report.includes("private-fixture"));
    };
    unknown();
    NodeFS.writeFileSync(file, "quit finalizers ended\n");
    const since = quitStepsMark(userData);
    unknown(since);
    NodeFS.appendFileSync(file, "quit ending the helpers\nquit lazurio-device shutdown requested");
    unknown(since);
    assert.isFalse(quitSteps(userData, since).includes("shutdown requested"));
    NodeFS.appendFileSync(file, " private-fixture\n");
    unknown(since);
    NodeFS.appendFileSync(file, "quit lazurio-device reader ended\n");
    NodeFS.utimesSync(file, 0, started / 1000 - 1);
    unknown(since);
    NodeFS.utimesSync(file, 0, started / 1000 + 60);
    unknown(since);
  } finally {
    removeUserData(userData);
  }
});

it("keeps the filtered steps in the first report when only the timing read fails", async () => {
  // Apply and restore the one-shot failure on the built-in module's ESM bindings.
  const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
  const userData = temporaryUserData();
  try {
    const file = NodePath.join(userData, "e2e-restarts");
    const steps = "quit ending the helpers\nquit lazurio-device stop wait started\n";
    NodeFS.writeFileSync(file, "quit private-fixture\n" + steps);
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    const stat = vi
      .spyOn(process.getBuiltinModule("node:fs"), "statSync")
      .mockImplementationOnce(() => {
        throw new Error("private-fixture");
      });
    syncBuiltinESMExports();
    const result = await closeOrTell(
      {
        close: async () => {
          throw new Error("private-fixture");
        },
      },
      { name: "test", child: undefined, userData, output: [], timeLastStep: true },
    ).catch((error: unknown) => (error instanceof Error ? error.message : "unknown"));
    assert.strictEqual(result, "test: app.close() failed");
    assert.strictEqual(stat.mock.calls.length, 1);
    assert.isTrue(stat.mock.calls[0]?.[0] === file);
    assert.strictEqual(writes.length, 1);
    const report = writes.join("");
    assert.isFalse(report.includes(userData) || report.includes("private-fixture"));
    assert.isTrue(report.includes(steps + "last step timing unavailable"));
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    removeUserData(userData);
  }
});

it("only accepts the complete independent callback after this Device wait on a timed close", () => {
  const started = "lazurio-app-e2e quit lazurio-device stop wait started\n";
  const line = "lazurio-app-e2e device-wait-loop";
  const hidden = "private-fixture\n";
  const seen = "Device wait: main loop callback after 2 s observed\n";
  const unknown = "Device wait: main loop callback after 2 s unconfirmed\n";
  assert.strictEqual(quitOutput([started, line, "\n"]), "");
  assert.strictEqual(quitOutput([hidden, started, line, "\n"], true), seen);
  assert.strictEqual(quitOutput([hidden, started, line], true), unknown);
  assert.strictEqual(quitOutput([line, "\n", started], true), unknown);
  assert.strictEqual(quitOutput([started, line, "-extra\n"], true), unknown);
  assert.strictEqual(quitOutput([], true), unknown);
});

it("observes a separate callback only once while the Device wait remains pending", async () => {
  vi.useFakeTimers();
  const writes: string[] = [];
  const observe = observeDeviceWait((line) => writes.push(line));
  observe("lazurio-tailnet stop wait started");
  observe("lazurio-device shutdown requested");
  assert.strictEqual(vi.getTimerCount(), 0);
  observe("lazurio-device stop wait started");
  await vi.advanceTimersByTimeAsync(2000);
  assert.strictEqual(writes.length, 0);
  await vi.advanceTimersByTimeAsync(18_000);
  assert.isTrue(writes.length === 1 && writes[0] === "lazurio-app-e2e device-wait-loop\n");
  assert.strictEqual(vi.getTimerCount(), 0);
});

it.each(["completed", "failed"])("cancels the independent callback on stop wait %s", (result) => {
  vi.useFakeTimers();
  const observe = observeDeviceWait();
  observe("lazurio-device stop wait started");
  assert.strictEqual(vi.getTimerCount(), 1);
  observe(`lazurio-device stop wait ${result}`);
  assert.strictEqual(vi.getTimerCount(), 0);
});

it("leaves a lost diagnostic write unconfirmed without listening for stream errors", async () => {
  vi.useFakeTimers();
  const listeners = process.stdout.listenerCount("error");
  const write = vi.fn(() => {
    throw new Error("private-fixture");
  });
  const observe = observeDeviceWait(write);
  observe("lazurio-device stop wait started");
  await vi.advanceTimersByTimeAsync(2100);
  assert.strictEqual(write.mock.calls.length, 1);
  assert.strictEqual(process.stdout.listenerCount("error"), listeners);
  assert.strictEqual(vi.getTimerCount(), 0);
});
