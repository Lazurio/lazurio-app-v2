// @effect-diagnostics-next-line nodeBuiltinImport:off - A controlled Electron output stream.
import * as NodeStream from "node:stream";

import { assert, describe, it } from "@effect/vitest";

import { signInOutput } from "./first-run-address.ts";

describe("First run browser handoff", () => {
  it("keeps a buffered offer, waits for a complete retry and ignores unrelated output", async () => {
    const stdout = new NodeStream.PassThrough();
    const output = signInOutput(stdout);
    stdout.write("other output\nlazurio-app-e2e system-browser first\r\n");
    assert.strictEqual(await output.nextAddress("system-browser", 1), "first");
    const retry = output.nextAddress("system-browser", 2);
    stdout.write("lazurio-app-e2e system-brow");
    stdout.write("ser sec");
    stdout.write("ond\n");
    assert.strictEqual(await retry, "second");
    assert.strictEqual(output.count(), 2);
    output.dispose();
    assert.strictEqual(stdout.listenerCount("data"), 0);
  });

  it("rejects a partial line on close without printing its contents", async () => {
    const stdout = new NodeStream.PassThrough();
    const output = signInOutput(stdout);
    const result = output.nextAddress("sign-in-offered", 1).catch((error: Error) => error.message);
    stdout.end("lazurio-app-e2e sign-in-offered private-value");
    assert.strictEqual(await result, "sign-in-offered attempt 1: output ended");
    output.dispose();
  });

  it("settles a pending handoff and detaches the reader on cleanup", async () => {
    const stdout = new NodeStream.PassThrough();
    const output = signInOutput(stdout);
    const result = output.nextAddress("system-browser", 2).catch((error: Error) => error.message);
    output.dispose();
    assert.strictEqual(await result, "system-browser attempt 2: output ended");
    for (const event of ["data", "end", "close", "error"]) {
      assert.strictEqual(stdout.listenerCount(event), 0);
    }
  });

  it("bounds a missing handoff and reports the attempt without the link", async () => {
    const stdout = new NodeStream.PassThrough();
    const output = signInOutput(stdout);
    const deadline = new AbortController();
    const result = output
      .nextAddress("system-browser", 1, deadline.signal)
      .catch((error: Error) => error.message);
    deadline.abort();
    assert.strictEqual(await result, "system-browser attempt 1: missing handoff");
    stdout.write("lazurio-app-e2e sign-in-offered private-value\n");
    const wrong = output.nextAddress("system-browser", 1).catch((error: Error) => error.message);
    assert.strictEqual(await wrong, "system-browser attempt 1: wrong handoff");
    output.dispose();
  });
});
