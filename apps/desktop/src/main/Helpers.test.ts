import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@lazurio/app-shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forwardOutput, startAll } from "./Helpers.ts";

// A helper's last messages after Shutdown reach the app before the app learns that the helper
// stopped (docs/adr/0006, point 7): the updater installs only on a DeviceStopped it has read.
// Real processes on the real clock: the two seconds a helper gets to exit are the system's.

const runFake = (afterShutdown: "stop" | "linger", quitStep?: (step: string) => void) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fake = path.join(import.meta.dirname, "fake-device-helper.ts");
    const helpersScope = yield* Scope.make();
    const [helper] = yield* startAll(
      [{ name: "lazurio-device", path: process.execPath, args: [fake, afterShutdown] }],
      quitStep,
    ).pipe(Scope.provide(helpersScope));
    if (helper === undefined || Option.isNone(helper.connection)) {
      return assert.fail(`the fake helper did not start: ${JSON.stringify(helper?.status)}`);
    }
    const connection = helper.connection.value;
    // Read outside the helpers' scope, as the main process does.
    const reading = yield* connection.events.pipe(
      Stream.map((message) => message.kind.case),
      Stream.runCollect,
      Effect.forkScoped,
    );
    assert.isFalse(yield* connection.stopping);
    yield* Scope.close(helpersScope, Exit.void);
    assert.isTrue(yield* connection.stopping);
    const stopped = yield* connection.stopped;
    // The events end once the helper's output ended; a helper still running keeps them open.
    const received = stopped ? [...(yield* Fiber.join(reading))] : [];
    return { stopped, received };
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("Helpers", () => {
  it.live.each(["stop", "linger"] as const)(
    "reports an exit code only when observed during the stop wait (%s)",
    (mode) =>
      Effect.gen(function* () {
        const steps: string[] = [];
        const { stopped } = yield* runFake(mode, (step) => steps.push(step));
        assert.strictEqual(stopped, mode === "stop");
        assert.strictEqual(steps[0], "lazurio-device shutdown requested");
        assert.isAbove(steps.indexOf("lazurio-device stop wait started"), 0);
        assert.isBelow(
          steps.indexOf("lazurio-device stop wait started"),
          steps.indexOf(
            mode === "stop"
              ? "lazurio-device stop wait completed"
              : "lazurio-device stop wait failed",
          ),
        );
        assert.sameMembers(steps, [
          "lazurio-device stop wait started",
          "lazurio-device shutdown requested",
          "lazurio-device writer ended",
          "lazurio-device reader ended",
          ...(mode === "stop"
            ? ["lazurio-device exit code observed", "lazurio-device stop wait completed"]
            : ["lazurio-device stop wait failed"]),
        ]);
      }),
  );

  it.live.each(["stop", "linger"] as const)(
    "observes both branches of the original stop timeout separately (%s)",
    (mode) =>
      Effect.gen(function* () {
        const file: string[] = [];
        const output: string[] = [];
        const { stopped } = yield* runFake(
          mode,
          Object.assign((step: string) => output.push(step), {
            waitStep: (step: string) => file.push(step),
          }),
        );
        assert.strictEqual(stopped, mode === "stop");
        assert.strictEqual(file[0], "lazurio-device stop sleep called");
        assert.sameMembers(file, [
          "lazurio-device stop sleep called",
          ...(mode === "stop"
            ? ["lazurio-device stop work completed", "lazurio-device stop sleep interrupted"]
            : ["lazurio-device stop sleep completed", "lazurio-device stop work interrupted"]),
        ]);
        for (const step of file) assert.notInclude(output, step);
      }),
  );

  it.live("keeps a stop when the private wait trace cannot be written", () =>
    Effect.gen(function* () {
      const { stopped } = yield* runFake(
        "stop",
        Object.assign(() => {}, {
          waitStep: () => {
            throw new Error("unavailable");
          },
        }),
      );
      assert.isTrue(stopped);
    }),
  );

  it.live("a failed diagnostic write cannot fail a stop", () =>
    Effect.gen(function* () {
      const { stopped } = yield* runFake("stop", () => {
        throw new Error("unavailable");
      });
      assert.isTrue(stopped);
    }),
  );

  it.live(
    "confirms a stop only after the helper's output ended with its last message, then ends its events",
    () =>
      Effect.gen(function* () {
        const { stopped, received } = yield* runFake("stop");
        assert.isTrue(stopped);
        assert.deepStrictEqual(received, ["deviceStopped"]);
      }),
  );

  it.live("does not confirm the stop of a helper that does not exit within two seconds", () =>
    Effect.gen(function* () {
      const { stopped } = yield* runFake("linger");
      assert.isFalse(stopped);
    }),
  );

  // Windows uses taskkill /T /F. Only a POSIX helper can catch SIGTERM and stay alive.
  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "ends an unresponsive helper at scope close without confirming its stop",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const trace = yield* fs.makeTempFileScoped();
        const fake = path.join(import.meta.dirname, "fake-device-helper.ts");
        const scope = yield* Scope.fork(yield* Effect.scope);
        const [helper] = yield* startAll([
          { name: "lazurio-device", path: process.execPath, args: [fake, "resist", trace] },
        ]).pipe(Scope.provide(scope));
        if (helper === undefined || Option.isNone(helper.connection)) {
          return assert.fail("the test helper did not start");
        }
        const connection = helper.connection.value;
        // Only the scope stops it. Calling connection.shutdown here would mask the regression.
        yield* Scope.close(scope, Exit.void);
        assert.isFalse(yield* connection.stopped);
        assert.isFalse(isAlive(connection.pid));
        assert.strictEqual(yield* fs.readFileString(trace), "shutdown\neof\nterm\n");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "fails a request at once when the helper's output ends, and never says the app stopped it",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fake = path.join(import.meta.dirname, "fake-device-helper.ts");
        const [helper] = yield* startAll([
          { name: "lazurio-device", path: process.execPath, args: [fake, "crash"] },
        ]);
        if (helper === undefined || Option.isNone(helper.connection)) {
          return assert.fail(`the fake helper did not start: ${JSON.stringify(helper?.status)}`);
        }
        const connection = helper.connection.value;
        assert.isNumber(connection.pid);
        const ending = yield* connection.events.pipe(Stream.runDrain, Effect.forkScoped);
        const answer = yield* connection
          .request({ case: "stopAgent", value: {} })
          .pipe(Effect.flip);
        assert.include(answer.message, "its output ended");
        yield* Fiber.join(ending);
        const again = yield* connection.request({ case: "stopAgent", value: {} }).pipe(Effect.flip);
        assert.include(again.message, "its output ended");
        assert.isFalse(yield* connection.stopping);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("ends by its PID a helper whose output ended while its process runs on", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fake = path.join(import.meta.dirname, "fake-device-helper.ts");
      const [helper] = yield* startAll([
        { name: "lazurio-device", path: process.execPath, args: [fake, "mute"] },
      ]);
      if (helper === undefined || Option.isNone(helper.connection)) {
        return assert.fail(`the fake helper did not start: ${JSON.stringify(helper?.status)}`);
      }
      const connection = helper.connection.value;
      yield* connection.events.pipe(Stream.runDrain);
      assert.isFalse(yield* connection.stopping);
      assert.isTrue(isAlive(connection.pid));
      yield* connection.end;
      assert.isFalse(isAlive(connection.pid));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The fail-safe of Agent Desktop's switches (DeviceService.endHelper): the app stops the helper
  // while its scope still lives.
  it.live.each(["stop", "linger"] as const)(
    "shuts a helper down at once, by its PID when it does not exit (%s), and says it exited",
    (afterShutdown) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fake = path.join(import.meta.dirname, "fake-device-helper.ts");
        const [helper] = yield* startAll([
          { name: "lazurio-device", path: process.execPath, args: [fake, afterShutdown] },
        ]);
        if (helper === undefined || Option.isNone(helper.connection)) {
          return assert.fail(`the fake helper did not start: ${JSON.stringify(helper?.status)}`);
        }
        const connection = helper.connection.value;
        const reading = yield* connection.events.pipe(
          Stream.map((message) => message.kind.case),
          Stream.runCollect,
          Effect.forkScoped,
        );
        assert.isTrue(yield* connection.shutdown);
        assert.isTrue(yield* connection.stopping);
        assert.isFalse(isAlive(connection.pid));
        assert.deepStrictEqual([...(yield* Fiber.join(reading))], ["deviceStopped"]);
        // A second stop, the scope's end among them, waits for the first.
        assert.isTrue(yield* connection.shutdown);
        assert.strictEqual(yield* connection.stopped, afterShutdown === "stop");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

// Signal 0 checks that the process exists and ends nothing.
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("a helper's own output", () => {
  it.effect("reaches the main process's stderr as whole lines named after the helper", () =>
    Effect.gen(function* () {
      const written: Array<string> = [];
      const encode = (text: string) => new TextEncoder().encode(text);
      // A line split across chunks, a multi-byte character split too, and a last line without its end.
      const bytes = encode("node: up\nnode: cert ✓\nlast");
      const chunks = [bytes.slice(0, 5), bytes.slice(5, 21), bytes.slice(21)];
      yield* forwardOutput("lazurio-tailnet", Stream.fromIterable(chunks), (line) => {
        written.push(line);
      });
      assert.deepStrictEqual(written, [
        "[lazurio-tailnet] node: up\n",
        "[lazurio-tailnet] node: cert ✓\n",
        "[lazurio-tailnet] last\n",
      ]);
    }),
  );
});
