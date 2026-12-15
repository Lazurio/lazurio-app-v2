import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

// Test-only timing overrides, and the tests' Native Chat Environments, are read only inside
// main.ts's testHooks, which a packaged app or a start without LAZURIO_APP_E2E leaves first; the
// hooks it returns there, the quit's steps among them, do nothing.
const LIMITS = [
  "LAZURIO_APP_E2E_REVOCATION_WITHIN_MS",
  "LAZURIO_APP_E2E_STALL_MS",
  "LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS",
] as const;

describe("main.ts's test hooks", () => {
  it.effect("read timing overrides for tests only behind their gate", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const source = yield* (yield* FileSystem.FileSystem).readFileString(
        path.join(import.meta.dirname, "main.ts"),
      );
      const start = source.indexOf("const testHooks = Effect.gen(function* () {");
      const end = source.indexOf("\n});\n", start);
      assert.isAbove(start, -1);
      const hooks = source.slice(start, end);
      const gate = hooks.indexOf("if (!enabled) {");
      // The gate: never in a packaged app, only with LAZURIO_APP_E2E, and it returns first.
      assert.match(hooks.slice(0, gate), /!Electron\.app\.isPackaged &&/u);
      // Off by default: without the variable, an unpackaged start is no test either.
      assert.match(
        hooks.slice(0, gate),
        /Config\.Boolean\("LAZURIO_APP_E2E"\)\.pipe\(Config\.withDefault\(false\)\)/u,
      );
      for (const limit of LIMITS) {
        const position = hooks.indexOf(limit);
        assert.isAbove(position, hooks.indexOf("return {", gate), limit);
        // Nowhere else in main.ts.
        assert.strictEqual(source.split(limit).length - 1, 1, limit);
      }
      // Behind the gate the quit's steps and the program's end do nothing: nothing is written
      // to the disk or the output outside a test. Only the enabled hooks write.
      const disabled = hooks.slice(gate, hooks.indexOf("\n  }\n", gate));
      assert.include(disabled, "quitStep: (_step: string) => {},");
      assert.include(disabled, "programEnds: (_how: string) => {},");
      assert.isTrue(
        /Helpers\.startAll\([^;]+hooks\.fixtures \? hooks\.quitStep : undefined,/u.test(source),
      );
      assert.notInclude(disabled, "appendFileSync");
      assert.notInclude(disabled, "process.stdout.write");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
