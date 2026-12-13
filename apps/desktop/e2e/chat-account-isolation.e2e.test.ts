// End-to-end (Q23 K1.1): what one Lazurio account leaves in Chat is not there for another account
// signed in later in the same app profile. Account A searches in Chat's sidebar; after a plain
// sign-out, account B's Chat neither offers A's search in its history nor reads it from its own
// storage, also after a restart; A, signed in again, has it back. Synthetic data only: a local
// fake Lazurio Auth gives each sign-in the subject the test chose, and no Environment is listed.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server plays Lazurio Auth.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, expect, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const MARK = "Q23-HOST-A-71F4";
const HISTORY_KEY = "t3code:thread-search-history:v1";

let auth: NodeHttp.Server;
let issuer: string;
let userData: string;
let app: ElectronApplication | undefined;
let subject = "q23-a";
let signIns = 0;
let offered = "";
const nonces = new Map<string, { readonly nonce: string; readonly subject: string }>();

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const token = (claims: Record<string, unknown>) =>
  [segment({ alg: "none", typ: "JWT" }), segment(claims), ""].join(".");
const times = { iat: 1_600_000_000, exp: 4_102_444_800 };

const readBody = (request: NodeHttp.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

const json = (response: NodeHttp.ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

const serveAuth = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
  const url = new URL(request.url ?? "/", issuer);
  const path = url.pathname.replace(new URL(issuer).pathname, "");
  const body = await readBody(request);
  switch (`${request.method} ${path}`) {
    case "GET /.well-known/openid-configuration":
      return json(response, 200, {
        issuer,
        authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
        token_endpoint: `${issuer}/protocol/openid-connect/token`,
        revocation_endpoint: `${issuer}/protocol/openid-connect/revoke`,
      });
    case "GET /protocol/openid-connect/auth": {
      signIns += 1;
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      const code = `code-${signIns}`;
      nonces.set(code, { nonce: url.searchParams.get("nonce") ?? "", subject });
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      back.searchParams.set("iss", issuer);
      response.writeHead(302, { location: back.toString() });
      response.end();
      return;
    }
    case "POST /protocol/openid-connect/token": {
      const form = new URLSearchParams(body);
      const signIn = nonces.get(form.get("code") ?? "");
      const scope = form.get("scope") ?? "openid lazurio-device-entry lazurio-network-directory";
      const sub = signIn?.subject ?? subject;
      return json(response, 200, {
        ...(form.get("grant_type") === "authorization_code" && signIn !== undefined
          ? {
              id_token: token({
                iss: issuer,
                aud: "lazurio-app",
                azp: "lazurio-app",
                sub,
                nonce: signIn.nonce,
                ...times,
              }),
            }
          : {}),
        access_token: token({
          iss: issuer,
          aud: scope.includes(" ") ? "account" : scope,
          azp: "lazurio-app",
          sub,
          scope,
          ...times,
        }),
        token_type: "Bearer",
        expires_in: 300,
        refresh_token: `refresh-${signIns}`,
        scope,
      });
    }
    case "POST /protocol/openid-connect/revoke":
      response.writeHead(200);
      response.end();
      return;
    // No network and no Environment: the test needs Chat's own page, not a target.
    case "GET /lazurio-network-directory/networks":
      return json(response, 503, { error: "network_directory_unavailable" });
    default:
      response.writeHead(404);
      response.end();
  }
};

const launch = async () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("LAZURIO_") || key.startsWith("NODE_") || key === "ELECTRON_RUN_AS_NODE") {
      delete env[key];
    }
  }
  const running = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, ".."), "--show-native-chat", "--lang=en-US"],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_AUTH_ISSUER: issuer,
      LAZURIO_APP_NATIVE_CHAT: "true",
      LAZURIO_APP_E2E_NODE: process.execPath,
      LAZURIO_APP_E2E_TAILNET_HELPER: NodePath.resolve(
        import.meta.dirname,
        "fake-tailnet-helper.ts",
      ),
      LAZURIO_APP_E2E_DEVICE_HELPER: NodePath.resolve(
        import.meta.dirname,
        "../src/main/fake-device-helper.ts",
      ),
    },
  });
  running.process().stdout?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    if (text.includes("lazurio-app-e2e sign-in-offered ")) offered = text;
  });
  app = running;
  return running;
};

const bar = (running: ElectronApplication) => localPage(running, "view=unified-topbar");

const accountOf = async (running: ElectronApplication) =>
  (await (await bar(running)).evaluate(() => window.lazurio.status())).account;

// Signs in through the app's own flow, the fake Auth answering for the chosen subject.
const signIn = async (running: ElectronApplication, who: string) => {
  subject = who;
  offered = "";
  const page = await bar(running);
  const doing = page.evaluate(() => window.lazurio.signInElsewhere());
  await expect.poll(() => offered.includes("lazurio-app-e2e sign-in-offered ")).toBe(true);
  const address = /lazurio-app-e2e sign-in-offered (\S+)/u.exec(offered)?.[1] ?? "";
  assert.strictEqual(new URL(address).origin, new URL(issuer).origin);
  // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
  const reply = await fetch(address, { redirect: "manual" });
  const back = reply.headers.get("location") ?? "";
  assert.strictEqual(new URL(back).hostname, "127.0.0.1");
  await page.evaluate((value) => window.lazurio.finishSignInElsewhere(value), back);
  await doing;
  await expect.poll(() => accountOf(running)).toBe("signed-in");
};

const signOut = async (running: ElectronApplication) => {
  await (await bar(running)).evaluate(() => window.lazurio.signOut());
  await expect.poll(() => accountOf(running)).toBe("signed-out");
};

// Runs in the Chat page the window shows now: the local page outside the default session, its
// document whatever partition it is in.
const inChat = (running: ElectronApplication, source: string) =>
  running.evaluate(async ({ BaseWindow, session }, code) => {
    const view = BaseWindow.getAllWindows()
      .flatMap((window) => window.contentView.children)
      .find(
        (child): child is Electron.WebContentsView =>
          "webContents" in child &&
          (child as Electron.WebContentsView).webContents.session !== session.defaultSession &&
          (child as Electron.WebContentsView).webContents.getURL() ===
            "lazurio-app://shell/index.html",
      );
    if (view === undefined || view.webContents.isLoading()) return null;
    if (code === "focus") {
      view.webContents.focus();
      return true;
    }
    return (await view.webContents.executeJavaScript(code, true)) as unknown;
  }, source);

const chatWhen = async <A>(
  running: ElectronApplication,
  source: string,
  ready: (a: A) => boolean,
) => {
  for (;;) {
    const value = (await inChat(running, source)) as A | null;
    if (value !== null && ready(value)) return value;
  }
};

const SEARCH = `document.querySelector('[aria-label="Search threads"]')`;
const HISTORY = `(() => {
  try {
    return JSON.parse(localStorage.getItem(${JSON.stringify(HISTORY_KEY)}) ?? "null")?.state?.queries ?? [];
  } catch { return ["unreadable"]; }
})()`;
const RECENT = `document.querySelector('[aria-label="Recent searches"]') !== null`;

// Types the search in Chat's sidebar as a person does, and leaves it with Enter and Escape.
const search = async (running: ElectronApplication, text: string) => {
  await chatWhen<boolean>(running, `${SEARCH} !== null`, Boolean);
  await inChat(running, "focus");
  await inChat(running, `(${SEARCH}.focus(), true)`);
  await running.evaluate(async ({ BaseWindow, session }, typed) => {
    const view = BaseWindow.getAllWindows()
      .flatMap((window) => window.contentView.children)
      .find(
        (child): child is Electron.WebContentsView =>
          "webContents" in child &&
          (child as Electron.WebContentsView).webContents.session !== session.defaultSession &&
          (child as Electron.WebContentsView).webContents.getURL() ===
            "lazurio-app://shell/index.html",
      );
    if (view === undefined) throw new Error("no Chat page");
    await view.webContents.insertText(typed);
    for (const keyCode of ["Enter", "Escape"]) {
      view.webContents.sendInputEvent({ type: "keyDown", keyCode });
      view.webContents.sendInputEvent({ type: "keyUp", keyCode });
    }
  }, text);
};

beforeAll(async () => {
  auth = NodeHttp.createServer((request, response) => {
    serveAuth(request, response).catch(() => {
      response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve) => auth.listen(0, "127.0.0.1", resolve));
  const address = auth.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  issuer = `http://127.0.0.1:${address.port}/realms/workspace`;
  userData = temporaryUserData();
});

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
  await new Promise<void>((resolve) => auth.close(() => resolve()));
});

describe("Chat's local data and the Lazurio account (Q23 K1.1)", () => {
  it("keeps account A's search from account B, after a sign-out and after a restart", async () => {
    let running = await launch();
    await signIn(running, "q23-a");
    await search(running, MARK);
    // A's own Chat keeps and offers it.
    await chatWhen<ReadonlyArray<string>>(running, HISTORY, (queries) => queries.includes(MARK));
    await chatWhen<boolean>(running, RECENT, Boolean);

    await signOut(running);
    await signIn(running, "q23-b");
    // B's Chat has its own page; nothing of A's is in its storage or its history menu.
    await chatWhen<boolean>(running, `${SEARCH} !== null`, Boolean);
    assert.notInclude((await inChat(running, HISTORY)) as ReadonlyArray<string>, MARK);
    assert.isFalse((await inChat(running, RECENT)) as boolean);

    // The same after a restart signed in as B.
    await running.close();
    app = undefined;
    running = await launch();
    await expect.poll(() => accountOf(running)).toBe("signed-in");
    await chatWhen<boolean>(running, `${SEARCH} !== null`, Boolean);
    assert.notInclude((await inChat(running, HISTORY)) as ReadonlyArray<string>, MARK);

    // A, signed in again, has its own search back.
    await signOut(running);
    await signIn(running, "q23-a");
    await chatWhen<ReadonlyArray<string>>(running, HISTORY, (queries) => queries.includes(MARK));
  });
});
