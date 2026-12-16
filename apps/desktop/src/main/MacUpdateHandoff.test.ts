import * as NodeEvents from "node:events";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { layerForProcess, MacUpdateHandoff } from "./MacUpdateHandoff.ts";

const fixture = (replyLimit?: () => AbortSignal) => {
  const calls: string[] = [];
  const checked = Deferred.makeUnsafe<void>();
  const native = Object.assign(new NodeEvents.EventEmitter(), {
    checkForUpdates: () => {
      calls.push("check");
      Deferred.doneUnsafe(checked, Effect.void);
    },
  });
  const updater = Object.assign(new NodeEvents.EventEmitter(), {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    autoRunAppAfterInstall: true,
    quitAndInstall: () => {
      calls.push(updater.autoRunAppAfterInstall ? "restart" : "quit");
    },
  });
  // MacUpdater forwards native errors and retains its own confirmation listener.
  native.on("error", (error) => updater.emit("error", error));
  native.on("update-downloaded", () => calls.push("observed"));
  updater.on("error", () => calls.push("error"));
  const limit = new AbortController();
  const owner = layerForProcess(native, updater, replyLimit ?? (() => limit.signal));
  const request = (relaunch: boolean) =>
    Effect.gen(function* () {
      const handoff = yield* MacUpdateHandoff;
      yield* handoff.start({ relaunch });
    }).pipe(Effect.provide(owner));
  const confirm = () => native.emit("update-downloaded");
  const fail = () => native.emit("error", new Error("native"));
  const assertDetached = () => {
    assert.strictEqual(NodeEvents.EventEmitter.getEventListeners(limit.signal, "abort").length, 0);
    assert.strictEqual(native.listenerCount("update-downloaded"), 1);
    assert.strictEqual(native.listenerCount("error"), 1);
    assert.strictEqual(native.listenerCount("update-not-available"), 0);
    assert.strictEqual(updater.listenerCount("error"), 1);
    assert.strictEqual(updater.listenerCount("update-not-available"), 0);
  };
  return {
    checked: Deferred.await(checked),
    calls,
    native,
    updater,
    request,
    confirm,
    fail,
    limit,
    assertDetached,
  };
};

describe("MacUpdateHandoff", () => {
  it.effect("does not issue a native request if waiting was already cancelled", () =>
    Effect.gen(function* () {
      const f = fixture();
      f.limit.abort();
      f.native.checkForUpdates = () => {
        f.calls.push("check");
        f.fail();
      };
      const error = yield* Effect.flip(f.request(false));
      assert.deepStrictEqual(f.calls, []);
      assert.strictEqual(error.reason, "cancelled");
      assert.strictEqual((yield* Effect.flip(f.request(true))).reason, "used");
      f.assertDetached();
    }),
  );

  it.effect("detaches without a native request if the host cannot set up the wait", () =>
    Effect.gen(function* () {
      const f = fixture(() => {
        throw new Error("wait setup");
      });
      assert.strictEqual((yield* Effect.flip(f.request(true))).reason, "failed");
      assert.deepStrictEqual(f.calls, []);
      f.assertDetached();
    }),
  );

  it.effect("cancels before dispatch when the limit expires during listener setup", () =>
    Effect.gen(function* () {
      const f = fixture();
      f.native.once("newListener", () => f.limit.abort());
      f.native.checkForUpdates = () => {
        f.calls.push("check");
        f.fail();
      };
      assert.strictEqual((yield* Effect.flip(f.request(false))).reason, "cancelled");
      assert.deepStrictEqual(f.calls, []);
      f.assertDetached();
    }),
  );

  it.effect.each([
    ["quit", "silence"],
    ["quit", "late confirmation"],
    ["restart", "silence"],
    ["restart", "late confirmation"],
  ] as const)("%s observes expiry despite stopImmediatePropagation with %s", ([choice, response]) =>
    Effect.gen(function* () {
      const relaunch = choice === "restart";
      const late = response === "late confirmation";
      const f = fixture();
      f.limit.signal.addEventListener("abort", (event) => {
        f.calls.push("abort");
        event.stopImmediatePropagation();
      });
      const listeners = () => [
        NodeEvents.EventEmitter.getEventListeners(f.limit.signal, "abort"),
        f.native.listeners("update-downloaded"),
        f.native.listeners("error"),
        f.native.listeners("update-not-available"),
        f.updater.listeners("error"),
        f.updater.listeners("update-not-available"),
      ];
      const original = listeners();
      const first = yield* Effect.forkChild(Effect.flip(f.request(relaunch)));
      yield* f.checked;
      f.limit.abort();
      // A late event must not be needed to finish the wait or clean up.
      const atExpiry = listeners();
      if (late) f.confirm();
      assert.deepStrictEqual(atExpiry, original);
      assert.strictEqual((yield* Fiber.join(first)).reason, "unknown");
      assert.strictEqual((yield* Effect.flip(f.request(!relaunch))).reason, "used");
      assert.deepStrictEqual(listeners(), original);
      assert.deepStrictEqual(f.calls, late ? ["check", "abort", "observed"] : ["check", "abort"]);
    }),
  );

  it.effect("settles silence as unknown without allowing another attempt or a late exit", () =>
    Effect.gen(function* () {
      for (const relaunch of [true, false]) {
        const f = fixture();
        const first = yield* Effect.forkChild(Effect.flip(f.request(relaunch)));
        yield* f.checked;
        f.limit.abort();
        f.assertDetached();
        assert.strictEqual((yield* Fiber.join(first)).reason, "unknown");
        assert.strictEqual((yield* Effect.flip(f.request(!relaunch))).reason, "used");
        f.confirm();
        f.fail();
        assert.deepStrictEqual(f.calls, ["check", "observed", "error"]);
      }
    }),
  );

  it.effect("keeps the first of confirmation and expiry in the same native call", () =>
    Effect.gen(function* () {
      for (const relaunch of [true, false]) {
        const expired = fixture();
        expired.native.checkForUpdates = () => {
          expired.limit.abort();
          expired.confirm();
        };
        assert.strictEqual((yield* Effect.flip(expired.request(relaunch))).reason, "unknown");
        assert.deepStrictEqual(expired.calls, ["observed"]);
        expired.assertDetached();

        const confirmed = fixture();
        confirmed.native.checkForUpdates = () => {
          confirmed.confirm();
          confirmed.limit.abort();
        };
        yield* confirmed.request(relaunch);
        assert.deepStrictEqual(confirmed.calls, ["observed", relaunch ? "restart" : "quit"]);
        confirmed.assertDetached();
      }
    }),
  );

  it.effect("keeps expiry ahead of a confirmation nested in an earlier abort listener", () =>
    Effect.gen(function* () {
      const f = fixture();
      f.limit.signal.addEventListener("abort", f.confirm, { once: true });
      const first = yield* Effect.forkChild(Effect.flip(f.request(true)));
      yield* f.checked;
      f.limit.abort();
      assert.strictEqual((yield* Fiber.join(first)).reason, "unknown");
      assert.deepStrictEqual(f.calls, ["check", "observed"]);
      f.assertDetached();
    }),
  );

  it.effect("rejects a restart after a failed quit even in a recreated service", () =>
    Effect.gen(function* () {
      const f = fixture();
      const first = yield* Effect.forkChild(Effect.flip(f.request(false)));
      yield* f.checked;
      f.fail();
      assert.strictEqual((yield* Fiber.join(first)).reason, "failed");
      assert.strictEqual((yield* Effect.flip(f.request(true))).reason, "used");
      f.confirm();
      assert.deepStrictEqual(f.calls, ["check", "error", "observed"]);
    }),
  );

  it.effect("keeps the first choice, waits for confirmation and ignores duplicates", () =>
    Effect.gen(function* () {
      for (const relaunch of [true, false]) {
        const f = fixture();
        const first = yield* Effect.forkChild(f.request(relaunch));
        yield* f.checked;
        assert.strictEqual((yield* Effect.flip(f.request(!relaunch))).reason, "used");
        assert.deepStrictEqual(f.calls, ["check"]);
        f.confirm();
        yield* Fiber.join(first);
        f.confirm();
        f.fail();
        assert.deepStrictEqual(f.calls, [
          "check",
          "observed",
          relaunch ? "restart" : "quit",
          "observed",
          "error",
        ]);
      }
    }),
  );

  it.effect("rejects confirmations nested in earlier failure listeners on either emitter", () =>
    Effect.gen(function* () {
      for (const source of ["native", "updater"] as const) {
        for (const event of ["error", "update-not-available"] as const) {
          const f = fixture();
          // Run before even the library's error forwarding on the native emitter.
          f[source].prependListener(event, f.confirm);
          const first = yield* Effect.forkChild(Effect.flip(f.request(false)));
          yield* f.checked;
          f[source].emit(event, new Error("synthetic"));
          assert.strictEqual((yield* Fiber.join(first)).reason, "failed");
          assert.strictEqual((yield* Effect.flip(f.request(true))).reason, "used");
          assert.deepStrictEqual(
            f.calls,
            event === "error" ? ["check", "observed", "error"] : ["check", "observed"],
          );
        }
      }
    }),
  );

  it.effect("keeps a native confirmation that started before a nested failure", () =>
    Effect.gen(function* () {
      for (const relaunch of [true, false]) {
        const f = fixture();
        f.native.prependListener("update-downloaded", () => {
          f.limit.abort();
          f.fail();
        });
        f.native.checkForUpdates = () => {
          f.confirm();
          f.updater.emit("update-not-available");
        };
        yield* f.request(relaunch);
        assert.deepStrictEqual(f.calls, ["error", "observed", relaunch ? "restart" : "quit"]);
      }
    }),
  );

  it.effect("keeps the original failure when forwarding it synchronously during check", () =>
    Effect.gen(function* () {
      const f = fixture();
      f.updater.on("error", () => {
        f.limit.abort();
        f.confirm();
      });
      f.native.checkForUpdates = () => {
        f.fail();
        f.confirm();
      };
      assert.strictEqual((yield* Effect.flip(f.request(true))).reason, "failed");
      assert.deepStrictEqual(f.calls, ["error", "observed", "observed"]);
    }),
  );

  it.effect("disarms synchronously before slow failure handling and reports once", () =>
    Effect.gen(function* () {
      const f = fixture();
      const saving = yield* Deferred.make<void>();
      const saved = yield* Deferred.make<void>();
      const first = yield* Effect.forkChild(
        f.request(true).pipe(
          Effect.catch(() =>
            Effect.gen(function* () {
              f.calls.push("save");
              yield* Deferred.succeed(saving, undefined);
              yield* Deferred.await(saved);
            }),
          ),
        ),
      );
      yield* f.checked;
      f.fail();
      yield* Deferred.await(saving);
      f.confirm();
      f.fail();
      assert.strictEqual((yield* Effect.flip(f.request(false))).reason, "used");
      yield* Deferred.succeed(saved, undefined);
      yield* Fiber.join(first);
      // Reporting may start before MacUpdater forwards the first error.
      assert.deepStrictEqual(
        f.calls.filter((call) => call !== "save"),
        ["check", "error", "observed", "error"],
      );
      assert.strictEqual(f.calls.filter((call) => call === "save").length, 1);
    }),
  );

  it.effect("lets the caller interrupt a silent request without rearming it", () =>
    Effect.gen(function* () {
      const f = fixture();
      const waiting = yield* Effect.forkChild(
        f.request(false).pipe(Effect.timeoutOption("5 seconds")),
      );
      yield* TestClock.adjust("4 seconds");
      assert.deepStrictEqual(f.calls, ["check"]);
      yield* TestClock.adjust("1 second");
      assert.isTrue(Option.isNone(yield* Fiber.join(waiting)));
      f.assertDetached();
      f.confirm();
      assert.strictEqual((yield* Effect.flip(f.request(true))).reason, "used");
      assert.deepStrictEqual(f.calls, ["check", "observed"]);
    }),
  );

  it.effect("detaches when its scope ends and ignores a late result", () =>
    Effect.gen(function* () {
      const f = fixture();
      yield* Effect.scoped(Effect.forkScoped(f.request(true)).pipe(Effect.andThen(f.checked)));
      f.assertDetached();
      f.confirm();
      assert.strictEqual((yield* Effect.flip(f.request(false))).reason, "used");
      assert.deepStrictEqual(f.calls, ["check", "observed"]);
    }),
  );

  it.effect("treats absence, exceptions and competing failures as terminal", () =>
    Effect.gen(function* () {
      for (const mode of ["absent", "throw", "error-then-throw", "quit-throws"]) {
        const f = fixture();
        f.native.checkForUpdates = () => {
          if (mode === "absent") f.native.emit("update-not-available");
          else if (mode === "quit-throws") f.confirm();
          else {
            if (mode === "error-then-throw") f.fail();
            throw new Error("check");
          }
        };
        f.updater.quitAndInstall = () => {
          throw new Error("quit");
        };
        assert.strictEqual((yield* Effect.flip(f.request(true))).reason, "failed");
        f.confirm();
        assert.strictEqual((yield* Effect.flip(f.request(true))).reason, "used");
        f.assertDetached();
      }
    }),
  );

  it.effect("refuses automatic handoff settings", () =>
    Effect.gen(function* () {
      for (const flag of ["autoDownload", "autoInstallOnAppQuit"] as const) {
        const f = fixture();
        f.updater[flag] = true;
        assert.strictEqual((yield* Effect.flip(f.request(false))).reason, "automatic");
        assert.deepStrictEqual(f.calls, []);
      }
    }),
  );
});
