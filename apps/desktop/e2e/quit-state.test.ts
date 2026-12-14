// The quit's steps of one launch apart from an earlier launch's with the same data (#26): a later
// quit that stops before its first step must not show the earlier, finished quit's steps.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test writes a steps file as the app does.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test's data folder on disk.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { processTree, quitOutput, quitSteps, quitStepsMark } from "./quit-state.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

describe("the quit's steps in e2e diagnostics", () => {
  it("reports helper roles and a held quit without paths or sign-in output", () => {
    const tree = processTree(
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
    const browser = "lazurio-app-e2e system-browser https://example.invalid/?code=fixture\n";
    assert.strictEqual(quitOutput([browser]), "");
    assert.strictEqual(
      quitOutput([browser, "lazurio-app-e2e quit-", "held\n"]),
      "stdout observed quit-held\n",
    );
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
});
