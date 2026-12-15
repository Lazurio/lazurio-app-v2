// Unit tests for Hardening's `navigation refused` static diagnostic fields (#32).
import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({
  WebContentsView: class {
    readonly webContents: unknown;
    constructor(options: { readonly webContents?: unknown } = {}) {
      this.webContents = options.webContents;
    }
  },
}));

import {
  guardWebContents,
  onOpenInView,
  refusedNavigationLog,
  registerView,
  type NavigationObserver,
} from "./Hardening.ts";
import { destinationOf, step, track } from "./Navigation.ts";

const STATIC_VIEWS = new Set(["Local", "Lazurio", "unknown"]);
const STATIC_UNDER_WAY = new Set(["Local", "Lazurio", "none"]);
const STATIC_DESTINATIONS = new Set(["Local", "Lazurio", "SystemBrowser", "Blocked", "unchecked"]);

type Listener = (...args: Array<unknown>) => void;

interface FakeWebContents {
  readonly contents: Electron.WebContents;
  readonly emit: (event: string, ...args: Array<unknown>) => void;
  readonly openWindow: (details: { readonly url: string }) => unknown;
}

const makeFakeContents = (): FakeWebContents => {
  const listeners = new Map<string, Array<Listener>>();
  let windowOpenHandler: ((details: { readonly url: string }) => unknown) | undefined;
  const fake = {
    on: (event: string, listener: Listener) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return fake;
    },
    once: (event: string, listener: Listener) => {
      const wrapped: Listener = (...args) => {
        const list = listeners.get(event);
        if (list !== undefined) {
          const index = list.indexOf(wrapped);
          if (index >= 0) list.splice(index, 1);
        }
        listener(...args);
      };
      return fake.on(event, wrapped);
    },
    setWindowOpenHandler: (handler: (details: { readonly url: string }) => unknown) => {
      windowOpenHandler = handler;
    },
    navigationHistory: {
      clear: () => {},
    },
    isDestroyed: () => false,
    close: () => {},
  };
  return {
    contents: fake as unknown as Electron.WebContents,
    emit: (event, ...args) => {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
    openWindow: (details) => windowOpenHandler?.(details),
  };
};

interface CapturedWarning {
  readonly message: string;
  readonly payload: unknown;
  readonly serialized: string;
}

const decodePayload = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));

const captureRefusedLog = async (run: () => void): Promise<CapturedWarning> => {
  const captured = Promise.withResolvers<CapturedWarning>();
  const capture = (...args: Array<unknown>) => {
    const message = args.find(
      (arg): arg is string => typeof arg === "string" && arg.includes("navigation refused"),
    );
    if (message === undefined) return;
    captured.resolve({
      message,
      payload: decodePayload(
        message.slice(message.indexOf("navigation refused ") + "navigation refused ".length),
      ),
      serialized: args
        .map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))
        .join(" "),
    });
  };
  const logSpy = vi.spyOn(console, "log").mockImplementation(capture);
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(capture);
  const infoSpy = vi.spyOn(console, "info").mockImplementation(capture);
  try {
    run();
    return await captured.promise;
  } finally {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    infoSpy.mockRestore();
  }
};

const silentObserver: NavigationObserver = {
  openExternally: () => {},
  refused: () => {},
};

describe("Hardening.refusedNavigationLog", () => {
  it.each([
    { address: "invalid", reason: "parse-type" },
    { address: "lazurio-app://other/", reason: "local-host" },
    { address: "data:,private", reason: "scheme" },
    { address: "https://user:private@example.invalid/", reason: "credentials" },
  ] as const)("separates $reason without exposing the input", ({ address, reason }) => {
    const decision = step(track("Lazurio"), { _tag: "Redirect", frame: "main", address });
    assert.isFalse(decision.allowed);
    if (!decision.allowed)
      assert.deepStrictEqual(decision.destination, { _tag: "Blocked", reason });
  });

  it("reports static view, underWay and destination tags without leaking any URL part", () => {
    const authUrl =
      "https://auth.lazurio.ai/realms/workspace/protocol/openid-connect/auth?client_id=e2e&state=secret-state#frag";
    const underWayUrl = "https://env.e2e.lazurio.io/oauth2/start?code=secret-code#uw-frag";
    const ssoUrl = "https://sso.corp.example/saml/login?token=secret-sso#sso-frag";
    const credUrl = "https://user:supersecret@auth.lazurio.ai/private/path?k=v#h";
    const localUrl = "lazurio-app://shell/index.html?token=local-secret#waiting";

    const unregistered = refusedNavigationLog(undefined, undefined, "main", "Redirect");
    assert.deepStrictEqual(unregistered, {
      frame: "main",
      step: "Redirect",
      view: "unknown",
      underWay: "none",
      destination: "unchecked",
      reason: "unregistered",
    });

    const localView = refusedNavigationLog(
      track("Local"),
      destinationOf(authUrl),
      "main",
      "Navigate",
    );
    assert.deepStrictEqual(localView, {
      frame: "main",
      step: "Navigate",
      view: "Local",
      underWay: "none",
      destination: "Lazurio",
      reason: "view-mismatch",
    });

    const started = step(track("Lazurio"), {
      _tag: "Start",
      address: underWayUrl,
      frame: "main",
    }).tracked;
    const withUnderWay = refusedNavigationLog(started, destinationOf(ssoUrl), "main", "Redirect");
    assert.deepStrictEqual(withUnderWay, {
      frame: "main",
      step: "Redirect",
      view: "Lazurio",
      underWay: "Lazurio",
      destination: "SystemBrowser",
      reason: "view-mismatch",
    });

    const blocked = refusedNavigationLog(
      track("Lazurio"),
      destinationOf(credUrl),
      "sub",
      "Navigate",
    );
    assert.deepStrictEqual(blocked, {
      frame: "sub",
      step: "Navigate",
      view: "Lazurio",
      underWay: "none",
      destination: "Blocked",
      reason: "credentials",
    });

    const localDest = refusedNavigationLog(
      track("Lazurio"),
      destinationOf(localUrl),
      "main",
      "WindowOpen",
    );
    assert.deepStrictEqual(localDest, {
      frame: "main",
      step: "WindowOpen",
      view: "Lazurio",
      underWay: "none",
      destination: "Local",
      reason: "window-policy",
    });

    for (const entry of [unregistered, localView, withUnderWay, blocked, localDest]) {
      assert.isTrue(STATIC_VIEWS.has(entry.view));
      assert.isTrue(STATIC_UNDER_WAY.has(entry.underWay));
      assert.isTrue(STATIC_DESTINATIONS.has(entry.destination));
      const newFields = JSON.stringify({
        view: entry.view,
        underWay: entry.underWay,
        destination: entry.destination,
      });
      assert.notInclude(newFields, "https://");
      assert.notInclude(newFields, "lazurio-app://");
      assert.notInclude(newFields, "auth.lazurio.ai");
      assert.notInclude(newFields, "env.e2e.lazurio.io");
      assert.notInclude(newFields, "sso.corp.example");
      assert.notInclude(newFields, "shell");

      const serialized = JSON.stringify(entry);
      assert.notInclude(serialized, "https://");
      assert.notInclude(serialized, "lazurio-app://");
      assert.notInclude(serialized, "realms");
      assert.notInclude(serialized, "secret");
      assert.notInclude(serialized, "oauth2");
      assert.notInclude(serialized, "saml");
      assert.notInclude(serialized, "supersecret");
      assert.notInclude(serialized, "env.e2e.lazurio.io");
      assert.notInclude(serialized, "?");
      assert.notInclude(serialized, "#");
    }
  });
});

describe("Hardening.guardWebContents refusal logging", () => {
  it("logs pre-refusal underWay kind on a refused redirect without leaking URL parts", async () => {
    const fake = makeFakeContents();
    registerView(fake.contents, "Lazurio");
    guardWebContents(silentObserver)(fake.contents);

    let prevented = false;
    const logged = await captureRefusedLog(() => {
      fake.emit("did-start-navigation", {
        url: "https://env.e2e.lazurio.io/oauth2/start?code=secret-start#s",
        isSameDocument: false,
        isMainFrame: true,
      });
      fake.emit("will-redirect", {
        url: "https://sso.corp.example/saml/login?token=secret-redirect#r",
        isMainFrame: true,
        preventDefault: () => {
          prevented = true;
        },
      });
    });

    assert.isTrue(prevented);
    assert.include(logged.message, "navigation refused");
    assert.deepStrictEqual(logged.payload, {
      frame: "main",
      step: "Redirect",
      view: "Lazurio",
      underWay: "Lazurio",
      destination: "SystemBrowser",
      reason: "view-mismatch",
    });
    assert.notInclude(logged.serialized, "https://");
    assert.notInclude(logged.serialized, "oauth2");
    assert.notInclude(logged.serialized, "saml");
    assert.notInclude(logged.serialized, "secret-start");
    assert.notInclude(logged.serialized, "secret-redirect");
    assert.notInclude(logged.serialized, "env.e2e.lazurio.io");
  });

  it("reports an unregistered redirect without inferring a destination", async () => {
    const fake = makeFakeContents();
    guardWebContents(silentObserver)(fake.contents);

    let prevented = false;
    const logged = await captureRefusedLog(() => {
      fake.emit("will-redirect", {
        url: "https://auth.lazurio.ai/realms/workspace/protocol/openid-connect/auth?client_id=e2e&state=secret-state#frag",
        isMainFrame: true,
        preventDefault: () => {
          prevented = true;
        },
      });
    });

    assert.isTrue(prevented);
    assert.include(logged.message, "navigation refused");
    assert.deepStrictEqual(logged.payload, {
      frame: "main",
      step: "Redirect",
      view: "unknown",
      underWay: "none",
      destination: "unchecked",
      reason: "unregistered",
    });
    assert.notInclude(logged.serialized, "realms");
    assert.notInclude(logged.serialized, "secret-state");
    assert.notInclude(logged.serialized, "client_id");
    assert.notInclude(logged.serialized, "#frag");
  });

  it("logs static diagnostic fields on a refused WindowOpen during sign-in without leaking query", async () => {
    const fake = makeFakeContents();
    registerView(fake.contents, "Lazurio");
    guardWebContents(silentObserver)(fake.contents);

    const logged = await captureRefusedLog(() => {
      fake.emit("did-start-navigation", {
        url: "https://auth.lazurio.ai/realms/workspace/protocol/openid-connect/auth?state=s",
        isSameDocument: false,
        isMainFrame: true,
      });
      fake.emit(
        "did-navigate",
        {},
        "https://auth.lazurio.ai/realms/workspace/protocol/openid-connect/auth?state=s",
      );
      fake.openWindow({
        url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=secret-google#g",
      });
    });

    assert.include(logged.message, "navigation refused");
    assert.deepStrictEqual(logged.payload, {
      frame: "main",
      step: "WindowOpen",
      view: "Lazurio",
      underWay: "none",
      destination: "unchecked",
      reason: "provider",
    });
    assert.notInclude(logged.serialized, "secret-google");
    assert.notInclude(logged.serialized, "/o/oauth2");
    assert.notInclude(logged.serialized, "#g");
  });

  it("logs static diagnostic fields on a refused Navigate through check() without leaking URL parts", async () => {
    const fake = makeFakeContents();
    registerView(fake.contents, "Local");
    guardWebContents(silentObserver)(fake.contents);

    let prevented = false;
    const logged = await captureRefusedLog(() => {
      fake.emit("will-frame-navigate", {
        url: "https://auth.lazurio.ai/realms/workspace/secret?token=secret-nav#n",
        isMainFrame: true,
        preventDefault: () => {
          prevented = true;
        },
      });
    });

    assert.isTrue(prevented);
    assert.include(logged.message, "navigation refused");
    assert.deepStrictEqual(logged.payload, {
      frame: "main",
      step: "Navigate",
      view: "Local",
      underWay: "none",
      destination: "Lazurio",
      reason: "view-mismatch",
    });
    assert.notInclude(logged.serialized, "realms");
    assert.notInclude(logged.serialized, "secret-nav");
    assert.notInclude(logged.serialized, "#n");
  });

  it("logs static diagnostic fields on a refused blank-handoff WindowOpen without leaking query", async () => {
    const source = makeFakeContents();
    const child = makeFakeContents();
    registerView(source.contents, "Lazurio");
    onOpenInView(source.contents, () => {});
    guardWebContents(silentObserver)(source.contents);
    guardWebContents(silentObserver)(child.contents);

    const decision = source.openWindow({ url: "about:blank" }) as {
      readonly action: string;
      readonly createWindow?: (options: Record<string, unknown>) => unknown;
    };
    assert.strictEqual(decision.action, "allow");
    assert.isDefined(decision.createWindow);
    decision.createWindow?.({ webContents: child.contents, webPreferences: {} });

    let prevented = false;
    const logged = await captureRefusedLog(() => {
      child.emit("will-frame-navigate", {
        url: "lazurio-app://shell/index.html?token=secret-local#w",
        isMainFrame: true,
        preventDefault: () => {
          prevented = true;
        },
      });
    });

    assert.isTrue(prevented);
    assert.include(logged.message, "navigation refused");
    assert.deepStrictEqual(logged.payload, {
      frame: "main",
      step: "WindowOpen",
      view: "Lazurio",
      underWay: "none",
      destination: "Local",
      reason: "window-policy",
    });
    assert.notInclude(logged.serialized, "lazurio-app://");
    assert.notInclude(logged.serialized, "index.html");
    assert.notInclude(logged.serialized, "secret-local");
    assert.notInclude(logged.serialized, "#w");
  });
});

describe("the redirect decision for an Environment sign-in", () => {
  const auth = "https://auth.lazurio.ai/realms/workspace?state=synthetic#private";
  it("reads the event address once and allows an ordinary Auth redirect", () => {
    const fake = makeFakeContents();
    registerView(fake.contents, "Lazurio");
    guardWebContents(silentObserver)(fake.contents);
    let reads = 0;
    let prevented = false;
    fake.emit("will-redirect", {
      get url() {
        reads++;
        return reads === 1 ? auth : "about:blank";
      },
      isMainFrame: true,
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.strictEqual(reads, 1);
    assert.isFalse(prevented);
  });

  it.each([
    { reason: "parse-type", failure: new TypeError("private") },
    { reason: "parse-range", failure: new RangeError("private") },
    { reason: "parse-error", failure: new Error("private") },
    { reason: "parse-other", failure: "private" },
  ])(
    "keeps the original $reason refusal even when later parsing succeeds",
    async ({ reason, failure }) => {
      const fake = makeFakeContents();
      registerView(fake.contents, "Lazurio");
      let prevented = 0;
      let opened = 0;
      let refused = 0;
      let reads = 0;
      guardWebContents({
        openExternally: () => {
          opened++;
        },
        refused: () => {
          refused++;
        },
      })(fake.contents);
      fake.emit("did-start-navigation", {
        isMainFrame: true,
        isSameDocument: false,
        url: "https://launchpad.example.lazurio.io/",
      });
      let parses = 0;
      // A one-shot parser fault models a possible discrepancy, not the cause of the CI failure.
      const nativeURL = URL;
      const logged = await captureRefusedLog(() => {
        vi.stubGlobal(
          "URL",
          new Proxy(nativeURL, {
            construct(target, args) {
              if (args[0] === auth && ++parses === 1) throw failure;
              return Reflect.construct(target, args);
            },
          }),
        );
        try {
          fake.emit("will-redirect", {
            get url() {
              reads++;
              return auth;
            },
            isMainFrame: true,
            preventDefault: () => {
              prevented++;
            },
          });
        } finally {
          vi.unstubAllGlobals();
        }
      });
      assert.strictEqual(reads, 1);
      assert.strictEqual(prevented, 1);
      assert.strictEqual(refused, 1);
      assert.strictEqual(opened, 0);
      // Only the existing external-browser policy checks the target again.
      assert.strictEqual(parses, 2);
      assert.isFalse(logged.serialized.includes("private"));
      assert.deepStrictEqual(logged.payload, {
        frame: "main",
        step: "Redirect",
        view: "Lazurio",
        underWay: "Lazurio",
        destination: "Blocked",
        reason,
      });
    },
  );
});
