// @effect-diagnostics-next-line nodeBuiltinImport:off - A lifecycle event source with no running program.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Check only the fixture's temporary profile.
import * as NodeFS from "node:fs";

import { afterEach, assert, it, vi } from "@effect/vitest";

import { childGoneCleanup } from "./child-process-gone-cleanup.ts";
import { REMOVE_USER_DATA_OPTIONS, removeUserData, temporaryUserData } from "./user-data.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const fixture = () => {
  const child = new NodeChildProcess.ChildProcess();
  Object.assign(child, { stdio: [] });
  const writes: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    writes.push(String(chunk));
    return true;
  });
  const server = {
    listening: true,
    closeAllConnections: vi.fn(),
    close: vi.fn((done: (error?: Error) => void) => done()),
  };
  return { child, server, writes, cleanup: childGoneCleanup() };
};

it("needs no callback from a missing or unstarted server", async () => {
  const { cleanup, server } = fixture();
  await cleanup.run(undefined, undefined, undefined);
  await childGoneCleanup().run(undefined, undefined, { ...server, listening: false });
  assert.strictEqual(server.close.mock.calls.length, 0);
});

it("removes its own profile after exit and stops the server once", async () => {
  const { cleanup, server, child, writes } = fixture();
  const profile = temporaryUserData();
  const close = async () => {
    Object.assign(child, { exitCode: 0 });
    child.emit("exit", 0, null);
  };
  await cleanup.run({ process: () => child, close }, profile, server);
  cleanup.reportPending();
  assert.isFalse(NodeFS.existsSync(profile));
  assert.strictEqual(server.close.mock.calls.length, 1);
  assert.strictEqual(child.listenerCount("exit") + child.listenerCount("close"), 0);
  assert.strictEqual(writes.length, 0);
});

it("keeps the first rejection and the live profile through server failures", async () => {
  const { cleanup, child, server, writes } = fixture();
  const profile = temporaryUserData();
  try {
    const error = new Error(profile);
    server.closeAllConnections.mockImplementation(() => {
      throw error;
    });
    server.close.mockImplementation((done) => done(error));
    const close = () => Promise.reject(error);
    const message = await cleanup
      .run({ process: () => child, close }, profile, server)
      .catch((failure: Error) => failure.message);
    assert.isTrue(String(message).startsWith("GPU test: Electron close rejected, process=running"));
    assert.isTrue(String(message).includes("server connections failed; server close failed"));
    assert.isFalse([message, ...writes].join("").includes(profile));
    assert.isTrue(NodeFS.existsSync(profile));
  } finally {
    removeUserData(profile);
  }
});

it("reports exit with a pending close once and ignores late settlement", async () => {
  const { cleanup, child, server, writes } = fixture();
  const late = Promise.withResolvers<void>();
  const result = cleanup.run(
    { process: () => child, close: () => late.promise },
    undefined,
    server,
  );
  Object.assign(child, { signalCode: "SIGTERM" });
  child.emit("exit", null, "SIGTERM");
  cleanup.reportPending();
  cleanup.reportPending();
  late.reject(new Error("late"));
  await result;
  assert.isTrue(writes[0]?.includes("Electron close pending, process=signalled"));
  assert.isTrue(writes[0]?.includes("promise=pending exit=observed-"));
  assert.strictEqual(child.listenerCount("exit") + child.listenerCount("close"), 0);
  assert.strictEqual(writes.length, 1);
  assert.strictEqual(server.close.mock.calls.length, 1);
});

it("distinguishes a missing server callback from a pending Electron close", async () => {
  const { cleanup, server, writes } = fixture();
  const late = Promise.withResolvers<void>();
  server.close.mockImplementation((done) => {
    void late.promise.then(() => done());
  });
  const result = cleanup.run(undefined, undefined, server);
  cleanup.reportPending();
  late.resolve();
  const message = await result.catch((failure: Error) => failure.message);
  assert.strictEqual(message, "GPU test: server close pending");
  assert.strictEqual(writes.length, 1);
});

it.each(["resolve", "reject"])(
  "reports pending removal and stops the server only once on late %s",
  async (settlement) => {
    const { cleanup, server, child, writes } = fixture();
    const profile = temporaryUserData();
    const removal = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const rm = vi.spyOn(NodeFS.promises, "rm").mockImplementation(() => {
      started.resolve();
      return removal.promise;
    });
    try {
      Object.assign(child, { exitCode: 0 });
      const result = cleanup.run({ process: () => child, close: async () => {} }, profile, server);
      await started.promise;
      assert.strictEqual(server.close.mock.calls.length, 0);
      assert.isTrue(
        rm.mock.calls[0]?.[0] === profile && rm.mock.calls[0]?.[1] === REMOVE_USER_DATA_OPTIONS,
      );
      const duplicate = await cleanup
        .run(undefined, undefined, server)
        .catch((error: Error) => error.message);
      assert.strictEqual(duplicate, "GPU test: cleanup already started");
      cleanup.reportPending();
      cleanup.reportPending();
      assert.strictEqual(server.close.mock.calls.length, 1);
      if (settlement === "reject") removal.reject(new Error(profile));
      else removal.resolve();
      const message = await result.catch((error: Error) => error.message);
      assert.isTrue(String(message).startsWith("GPU test: profile removal pending"));
      assert.strictEqual(
        String(message).includes("profile removal failed"),
        settlement === "reject",
      );
      assert.isFalse([message, ...writes].join("").includes(profile));
      assert.strictEqual(rm.mock.calls.length, 1);
      assert.strictEqual(server.closeAllConnections.mock.calls.length, 1);
      assert.strictEqual(server.close.mock.calls.length, 1);
    } finally {
      removeUserData(profile);
    }
  },
);

it("preserves close and removal failures when the remaining budget expires on the server", async () => {
  const { cleanup, child, server, writes } = fixture();
  const profile = temporaryUserData();
  const error = new Error(profile);
  const closing = Promise.withResolvers<(error?: Error) => void>();
  server.close.mockImplementation((done) => closing.resolve(done));
  vi.spyOn(NodeFS.promises, "rm").mockRejectedValue(error);
  try {
    Object.assign(child, { signalCode: "SIGTERM" });
    const result = cleanup.run(
      { process: () => child, close: () => Promise.reject(error) },
      profile,
      server,
    );
    const done = await closing.promise;
    cleanup.reportPending();
    done(error);
    const message = await result.catch((failure: Error) => failure.message);
    assert.isTrue(String(message).startsWith("GPU test: Electron close rejected"));
    assert.isTrue(
      String(message).endsWith("profile removal failed; server close pending; server close failed"),
    );
    assert.isFalse([message, ...writes].join("").includes(profile));
    assert.strictEqual(server.close.mock.calls.length, 1);
  } finally {
    removeUserData(profile);
  }
});

it.each(["rejected", "pending"])(
  "reports a %s close without reading the profile and stops the server even if reporting throws",
  async (state) => {
    const { cleanup, child, server, writes } = fixture();
    const profile = temporaryUserData();
    const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
    const read = vi.spyOn(process.getBuiltinModule("node:fs"), "readFileSync");
    try {
      syncBuiltinESMExports();
      vi.mocked(process.stderr.write).mockImplementation((chunk) => {
        writes.push(String(chunk));
        throw new Error(profile);
      });
      const late = Promise.withResolvers<void>();
      const close = () =>
        state === "rejected" ? Promise.reject(new Error(profile)) : late.promise;
      const result = cleanup.run({ process: () => child, close }, profile, server);
      if (state === "pending") {
        cleanup.reportPending();
        cleanup.reportPending();
        assert.strictEqual(server.close.mock.calls.length, 1);
        late.resolve();
      }
      const message = await result.catch((error: Error) => error.message);
      if (state === "rejected") {
        assert.isTrue(String(message).startsWith("GPU test: Electron close rejected"));
      }
      assert.isTrue(writes[0]?.includes(`Electron close ${state}, process=running`));
      assert.isTrue(writes[0]?.includes(`promise=${state} exit=unobserved`));
      assert.isFalse([message, ...writes].join("").includes(profile));
      assert.isFalse(read.mock.calls.some(([path]) => String(path).includes(profile)));
      assert.strictEqual(server.closeAllConnections.mock.calls.length, 1);
      assert.strictEqual(server.close.mock.calls.length, 1);
      assert.isTrue(NodeFS.existsSync(profile));
    } finally {
      read.mockRestore();
      syncBuiltinESMExports();
      removeUserData(profile);
    }
  },
);
