import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Electron from "electron";

import type { ChatAccountSnapshot } from "./AuthClient.ts";
import { LOCAL_ENTRY } from "./LocalScheme.ts";
import { makeChatOpening } from "./NativeChatOpening.ts";

const next = "lazurio.remote-desktop-bridge.v3";
const old = "lazurio.remote-desktop-bridge.v2";
const account = { issuer: "https://issuer.example", subject: "owner" };
const verified: ChatAccountSnapshot = {
  status: "verified",
  account: Option.some(account),
  sessionId: Option.some("first"),
};
const signedOut: ChatAccountSnapshot = {
  status: "signed-out",
  account: Option.none(),
  sessionId: Option.none(),
};

class Frame {
  readonly parent = null;
  readonly top = this;
  url = LOCAL_ENTRY;
  detached = false;
  isDestroyed = () => this.detached;
}

const setup = (snapshot = verified, hostVersion = next, clientVersion = next) => {
  const calls: string[] = [];
  const partitions: string[] = [];
  const sessions = new Map<string, object>();
  type BeforeRequest = NonNullable<Parameters<Electron.WebRequest["onBeforeRequest"]>[0]>;
  const state = {
    before: undefined as BeforeRequest | undefined,
    snapshot,
    persistent: false,
    onLoad: () => {},
    canceledOnLoad: false,
    reuse: false,
    prepare: Effect.void as Effect.Effect<void, Error>,
    read: Effect.void as Effect.Effect<void>,
  };
  const fromPartition = (name: string) => {
    partitions.push(name);
    const known = state.reuse ? Array.from(sessions.values()).at(-1) : sessions.get(name);
    if (known) return known;
    const persistent = state.persistent;
    const session = {
      isPersistent: () => persistent,
      webRequest: {
        onBeforeRequest: (before: BeforeRequest) => {
          state.before = before;
        },
      },
      getStoragePath: () => null,
      setPermissionRequestHandler: () => calls.push("harden"),
      setPermissionCheckHandler: () => {},
      setDevicePermissionHandler: () => {},
      setDisplayMediaRequestHandler: () => {},
    };
    sessions.set(name, session);
    return session;
  };
  const canceled = (url: string) => {
    let canceled = false;
    state.before?.(
      {
        resourceType: "mainFrame",
        webContentsId: 7,
        url,
      } as Electron.OnBeforeRequestListenerDetails,
      (response) => {
        canceled = response.cancel === true;
      },
    );
    return canceled;
  };
  class Contents {
    readonly id = 7;
    readonly session: unknown;
    mainFrame = new Frame();
    destroyed = false;
    readonly listeners = new Map<string, (event: unknown) => void>();
    constructor(session: unknown) {
      this.session = session;
    }
    on(name: string, f: (event: unknown) => void) {
      this.listeners.set(name, f);
    }
    once(name: string, f: (event: unknown) => void) {
      this.on(name, f);
    }
    emit(name: string, ev?: unknown) {
      this.listeners.get(name)?.(ev);
    }
    isDestroyed = () => this.destroyed;
    close() {
      this.destroyed = true;
      this.emit("destroyed");
    }
    loadURL(url: string) {
      calls.push("load");
      state.onLoad();
      this.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false });
      state.canceledOnLoad = canceled(url);
      if (state.canceledOnLoad) return Promise.reject(Error("request canceled"));
      return Promise.resolve();
    }
  }
  const created: Contents[] = [];
  class View {
    readonly webContents: Contents;
    constructor(options: Electron.WebContentsViewConstructorOptions) {
      calls.push("create");
      const prefs = options.webPreferences;
      assert.isTrue(prefs?.sandbox && prefs.contextIsolation && prefs.webSecurity);
      assert.isFalse(prefs?.nodeIntegration);
      assert.isUndefined(prefs?.preload);
      this.webContents = new Contents(prefs?.session);
      created.push(this.webContents);
    }
  }
  const host = makeChatOpening({
    hostVersion,
    clientVersion,
    readBindings: () => ({ exchanges: [], registered: [] }),
    currentAccount: Effect.suspend(() => Effect.as(state.read, state.snapshot)),
    prepare: () =>
      Effect.suspend(() => {
        calls.push("prepare");
        return state.prepare;
      }),
    electron: { session: { fromPartition }, WebContentsView: View } as unknown as Pick<
      typeof Electron,
      "session" | "WebContentsView"
    >,
  });
  const event = () => {
    const sender = created.at(-1);
    if (!sender) throw Error("missing view");
    return { sender, senderFrame: sender.mainFrame };
  };
  return { state, host, calls, partitions, event, canceled };
};

describe("temporary shared Chat opening", () => {
  it.effect(
    "rejects a foreign frame and a disposed document before consulting any operation target",
    () =>
      Effect.gen(function* () {
        const h = setup();
        const opening = Option.getOrThrow(yield* h.host.open);
        const event = h.event();
        const unreadable = {
          get receipt(): never {
            throw Error("unexpected receipt read");
          },
          get binding(): never {
            throw Error("unexpected binding read");
          },
        };
        const run = (source: typeof event) =>
          opening.runOperation(source, unreadable, Effect.void, () => {
            throw Error("unexpected effect");
          });
        assert.strictEqual(yield* run({ ...event, senderFrame: new Frame() }), "skipped");
        h.host.dispose();
        assert.strictEqual(yield* run(event), "skipped");
      }),
  );

  it.effect("rejects incomplete ownership and both mixed pairs before touching Electron", () =>
    Effect.gen(function* () {
      for (const snapshot of [
        signedOut,
        { ...signedOut, status: "unverified" as const },
        { ...signedOut, status: "needs-sign-in" as const },
        { ...verified, account: Option.none() },
        { ...verified, sessionId: Option.none() },
        { ...verified, sessionId: Option.some(" ") },
        { ...verified, account: Option.some({ ...account, subject: "" }) },
        { ...verified, account: Option.some({ ...account, issuer: " " }) },
      ]) {
        const h = setup(snapshot);
        assert.isTrue(Option.isNone(yield* h.host.open));
        assert.deepEqual(h.partitions, []);
      }
      for (const [host, client] of [
        [old, next],
        [next, old],
        [old, old],
        ["", ""],
        ["other", "other"],
        [next, next + " "],
      ] as const) {
        const h = setup(verified, host, client);
        assert.isTrue(Option.isNone(yield* h.host.open));
        assert.deepEqual(h.partitions, []);
      }
    }),
  );

  it.effect("rejects a persistent or previously issued session before preparing it", () =>
    Effect.gen(function* () {
      const h = setup();
      h.state.persistent = true;
      assert.isTrue(Option.isNone(yield* h.host.open));
      assert.deepEqual(h.calls, []);
      h.state.persistent = false;
      assert.isTrue(Option.isSome(yield* h.host.open));
      h.state.reuse = true;
      assert.isTrue(Option.isNone(yield* h.host.open));
      assert.deepEqual(h.calls, ["harden", "prepare", "create", "load"]);
    }),
  );

  it.effect("accepts only this live main frame and this exact sender in the new session", () =>
    Effect.gen(function* () {
      const h = setup();
      const first = Option.getOrThrow(yield* h.host.open);
      const event = h.event();
      assert.isTrue(yield* first.authorizeSender(event));
      for (const other of [
        { ...event, senderFrame: null },
        { ...event, senderFrame: new Frame() },
        { ...event, sender: { ...event.sender } },
        { ...event, sender: { ...event.sender, id: 8 } },
        { ...event, sender: { ...event.sender, session: {} } },
      ]) {
        assert.isFalse(yield* first.authorizeSender(other));
      }
      const second = Option.getOrThrow(yield* h.host.open);
      assert.isTrue(event.sender.destroyed);
      assert.isFalse(yield* second.authorizeSender(event));
      assert.isFalse(yield* first.authorizeSender(h.event()));
      assert.isTrue(yield* second.authorizeSender(h.event()));
      assert.strictEqual(h.partitions.length, 2);
      assert.strictEqual(new Set(h.partitions).size, 2);
      assert.isTrue(
        h.partitions.every(
          (p) => p.length > 0 && !p.startsWith("persist:") && !p.includes(account.subject),
        ),
      );
      assert.deepEqual(h.calls, [
        "harden",
        "prepare",
        "create",
        "load",
        "harden",
        "prepare",
        "create",
        "load",
      ]);
    }),
  );

  it.effect(
    "rechecks ownership after preparation and drops a sign-out before Auth catches up",
    () =>
      Effect.gen(function* () {
        for (const change of [
          signedOut,
          { ...verified, sessionId: Option.some("second") },
          { ...verified, account: Option.some({ ...account, issuer: "https://another.example" }) },
          { ...verified, account: Option.some({ ...account, subject: "another" }) },
          undefined,
        ]) {
          const h = setup();
          const entered = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          h.state.prepare = Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
          );
          const pending = yield* Effect.forkChild(h.host.open);
          yield* Deferred.await(entered);
          if (change) h.state.snapshot = change;
          else h.host.dispose();
          yield* Deferred.succeed(resume, undefined);
          assert.isTrue(Option.isNone(yield* Fiber.join(pending)));
          assert.deepEqual(h.calls, ["harden", "prepare"]);
        }
      }),
  );

  it.effect(
    "never carries approval over a document change, destruction, replacement or sign-out while waiting",
    () =>
      Effect.gen(function* () {
        for (const action of ["navigate", "destroy", "replace", "dispose", "frame"]) {
          const h = setup();
          const opening = Option.getOrThrow(yield* h.host.open);
          const event = h.event();
          const entered = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          h.state.read = Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
          );
          const pending = yield* Effect.forkChild(opening.authorizeSender(event));
          yield* Deferred.await(entered);
          h.state.read = Effect.void;
          if (action === "navigate")
            event.sender.emit("did-start-navigation", {
              url: LOCAL_ENTRY,
              isMainFrame: true,
              isSameDocument: false,
            });
          if (action === "destroy") event.sender.close();
          if (action === "frame") event.sender.mainFrame = new Frame();
          if (action === "replace") assert.isTrue(Option.isSome(yield* h.host.open));
          if (action === "dispose") h.host.dispose();
          yield* Deferred.succeed(resume, undefined);
          assert.isFalse(yield* Fiber.join(pending));
          assert.isFalse(yield* opening.authorizeSender(h.event()));
        }
      }),
  );

  it.effect(
    "revokes even the first request if sign-out starts before the load reaches the handler",
    () =>
      Effect.gen(function* () {
        const h = setup();
        h.state.onLoad = h.host.dispose;
        assert.isTrue(Option.isNone(yield* h.host.open));
        assert.isTrue(h.event().sender.destroyed);
        assert.isTrue(h.state.canceledOnLoad);
      }),
  );

  it.effect("closes on a session change during load and cannot revive an earlier document", () =>
    Effect.gen(function* () {
      const h = setup();
      h.state.onLoad = () => {
        h.state.snapshot = { ...verified, sessionId: Option.some("new") };
      };
      assert.isTrue(Option.isNone(yield* h.host.open));
      assert.isTrue(h.event().sender.destroyed);
      h.state.onLoad = () => {};
      h.state.snapshot = verified;
      const opening = Option.getOrThrow(yield* h.host.open);
      const event = h.event();
      h.state.snapshot = signedOut;
      assert.isFalse(yield* opening.authorizeSender(event));
      h.state.snapshot = verified;
      assert.isFalse(yield* opening.authorizeSender(event));
    }),
  );

  it.effect("drops an older pending preparation without closing the newer view", () =>
    Effect.gen(function* () {
      const h = setup();
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      h.state.prepare = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      const prior = yield* Effect.forkChild(h.host.open);
      yield* Deferred.await(entered);
      h.state.prepare = Effect.void;
      const current = Option.getOrThrow(yield* h.host.open);
      yield* Deferred.succeed(resume, undefined);
      assert.isTrue(Option.isNone(yield* Fiber.join(prior)));
      assert.isTrue(yield* current.authorizeSender(h.event()));
      h.host.dispose();
      assert.isTrue(h.event().sender.destroyed);
      assert.isTrue(Option.isNone(yield* h.host.open));
      assert.strictEqual(h.partitions.length, 2);
    }),
  );

  it.effect(
    "refuses a second main document before its handler runs, including same-URL reload",
    () =>
      Effect.gen(function* () {
        const h = setup();
        assert.isTrue(Option.isSome(yield* h.host.open));
        assert.isTrue(h.canceled(LOCAL_ENTRY));
      }),
  );
});
