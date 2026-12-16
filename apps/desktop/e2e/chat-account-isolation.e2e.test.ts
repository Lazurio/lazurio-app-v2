// End-to-end (Q23 K1.1): what one Lazurio account leaves in Chat is not there for another account
// signed in later in the same app profile.
// 1. Search history isolation on pinned Chat: account A searches in Chat's sidebar; pre-existing
//    legacy `Partitions/lazurio-chat` stays untouched and closed; after plain sign-out Chat stays
//    closed; account B's Chat neither reads nor offers A's search, also after a restart; A's
//    return is recorded separately.
// 2. Offline cold start and a different issuer with the same `sub`.
// 3. A restored session without `sub`: no prompt with Chat off. With Chat on, the person signs
//    out and back in from the status column. A refused return cannot open Chat.
// 4. Two prompts stashed via the editor, with one continuous synthetic target assignment.
// @effect-diagnostics-next-line nodeBuiltinImport:off - Distinct synthetic editor inputs per run.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Checks legacy partition sentinel and sealed session in synthetic userData.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A loopback-only Overview page.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolves the app and test files on disk.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

import { startFakeAuth, type FakeAuthHarness } from "./fake-auth.ts";
import { startFakeChatProject } from "./fake-chat-project.ts";
import { signInOutput } from "./first-run-address.ts";
import { columnPage, localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const MARK = "Q23-HOST-A-71F4";
const HISTORY_KEY = "t3code:thread-search-history:v1";

let authPrimary: FakeAuthHarness;
let authOtherIssuer: FakeAuthHarness;
let app: ElectronApplication | undefined;
const temporaryDirs: Array<string> = [];

const newUserData = (): string => {
  const dir = temporaryUserData();
  temporaryDirs.push(dir);
  return dir;
};

const launch = async (options: {
  readonly userData: string;
  readonly issuer: string;
  readonly nativeChat?: boolean;
  readonly project?: Awaited<ReturnType<typeof startFakeChatProject>>["env"];
  readonly overview?: string;
  readonly lang?: "cs-CZ" | "en-US";
}) => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("LAZURIO_") || key.startsWith("NODE_") || key === "ELECTRON_RUN_AS_NODE") {
      delete env[key];
    }
  }
  const nativeChat = options.nativeChat !== false;
  const args = [
    NodePath.resolve(import.meta.dirname, ".."),
    ...(options.project
      ? ["--host-resolver-rules=MAP localhost 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND"]
      : []),
    ...(nativeChat && !options.overview ? ["--show-native-chat"] : []),
    `--lang=${options.lang ?? "en-US"}`,
  ];
  const running = await _electron.launch({
    args,
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      ...(options.project
        ? {
            ...options.project,
            LAZURIO_FAKE_RUNNING_URL: `${options.issuer}/.well-known/openid-configuration`,
          }
        : {}),
      ...(options.lang === "cs-CZ" ? { LANG: "cs_CZ.UTF-8", LANGUAGE: "cs" } : {}),
      ...(options.overview ? { LAZURIO_APP_E2E_REMOTE_URL: options.overview } : {}),
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: options.userData,
      LAZURIO_APP_E2E_AUTH_ISSUER: options.issuer,
      ...(nativeChat ? { LAZURIO_APP_NATIVE_CHAT: "true" } : {}),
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
  app = running;
  return running;
};

const bar = (running: ElectronApplication) => localPage(running, "view=unified-topbar");

const liveColumn = async (running: ElectronApplication) => {
  const shell = await columnPage(running);
  await shell.locator('[data-status="live"]').waitFor({ state: "attached" });
  return shell;
};

const noRecoveryPrompt = async (running: ElectronApplication) => {
  const shell = await liveColumn(running);
  assert.isFalse(
    await shell.evaluate(async () => (await window.lazurio.status()).chatSignInRequired === true),
  );
  assert.strictEqual(await shell.locator("[data-chat-sign-in]").count(), 0);
  assert.strictEqual(await shell.locator("[data-networks-sign-in]").count(), 0);
};

// A hidden WebContentsView can still have a live DOM with focusable buttons.
const columnVisible = (running: ElectronApplication) =>
  running.evaluate(({ BaseWindow }) => {
    const column = BaseWindow.getAllWindows()
      .flatMap((window) => window.contentView.children)
      .find(
        (child) =>
          "webContents" in child &&
          (child as Electron.WebContentsView).webContents.getURL() ===
            "lazurio-app://shell/index.html",
      );
    if (!column) throw new Error("Missing status column");
    return column.getVisible() && column.getBounds().width > 0 && column.getBounds().height > 0;
  });

const signInChoices = async (running: ElectronApplication, shell: Page, cs: boolean) => {
  assert.isTrue(await columnVisible(running), "status column hidden");
  assert.isTrue(
    await shell.evaluate(async () => (await window.lazurio.status()).chatSignInRequired === true),
    "missing sign-in request",
  );
  const controls = shell.locator('[data-networks-sign-in="signed-out"]');
  await controls.waitFor();
  assert.strictEqual(
    await controls.locator("p").first().innerText(),
    cs
      ? "Pro otevření Chatu se přihlaste účtem Lazurio."
      : "Sign in with your Lazurio account to open Chat.",
  );
  const here = controls.getByRole("button", {
    name: cs ? "Přihlásit se účtem Lazurio" : "Sign in with Lazurio",
    exact: true,
  });
  const elsewhere = controls.getByRole("button", {
    name: cs ? "Přihlásit v jiném prohlížeči" : "Sign in in another browser",
    exact: true,
  });
  // Start wherever the person is, including after a cancelled attempt. Walk the actual
  // tab order to Copy status, then check both choices without focusing a control.
  const copy = shell.locator('[data-action="status-copy"]');
  const stops = await shell.locator("button:enabled, input:enabled, summary, a[href]").count();
  for (let i = 0; i < stops; i++) {
    if (await copy.evaluate((element) => element.matches(":focus-visible"))) break;
    await shell.keyboard.press("Tab");
  }
  assert.isTrue(await copy.evaluate((element) => element.matches(":focus-visible")));
  for (const button of [here, elsewhere]) {
    await shell.keyboard.press("Tab");
    assert.isTrue(await button.evaluate((element) => element.matches(":focus-visible")));
    assert.isTrue(await button.isEnabled());
  }
  assert.isFalse(await authPrimary.hasChatView(running));
};

const accountOf = (page: Page) =>
  page.evaluate(async () => (await window.lazurio.status()).account);

const expectAccount = async (
  running: ElectronApplication,
  expected: "signed-in" | "signed-out",
) => {
  // Loading the top bar and attaching Playwright can take longer than the account poll.
  // Wait only for that local page here, never for Chat or account verification.
  const page = await bar(running);
  await expect.poll(() => accountOf(page)).toBe(expected);
};

// Runs in the Chat page the window shows now: the local page outside the default session, its
// document whatever verified per-account partition it is in.
const inChat = (running: ElectronApplication, source: string) =>
  running.evaluate(async ({ BaseWindow, session }, code) => {
    const view = BaseWindow.getAllWindows()
      .flatMap((win) => win.contentView.children)
      .find(
        (child): child is Electron.WebContentsView =>
          "webContents" in child &&
          (child as Electron.WebContentsView).webContents.session !== session.defaultSession &&
          (child as Electron.WebContentsView).webContents
            .getURL()
            .startsWith("lazurio-app://shell/"),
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
  message?: string,
): Promise<A> => {
  let matched: A | undefined;
  await expect
    .poll(
      async () => {
        const value = (await inChat(running, source)) as A | null;
        if (value !== null && ready(value)) {
          matched = value;
          return true;
        }
        return false;
      },
      { timeout: 15_000, interval: 100, ...(message ? { message } : {}) },
    )
    .toBe(true);
  if (matched === undefined) throw new Error("chatWhen settled without a value");
  return matched;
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
      .flatMap((win) => win.contentView.children)
      .find(
        (child): child is Electron.WebContentsView =>
          "webContents" in child &&
          (child as Electron.WebContentsView).webContents.session !== session.defaultSession &&
          (child as Electron.WebContentsView).webContents
            .getURL()
            .startsWith("lazurio-app://shell/"),
      );
    if (view === undefined) throw new Error("no Chat page");
    await view.webContents.insertText(typed);
    for (const keyCode of ["Enter", "Escape"]) {
      view.webContents.sendInputEvent({ type: "keyDown", keyCode });
      view.webContents.sendInputEvent({ type: "keyUp", keyCode });
    }
  }, text);
};

const EDITOR = `document.querySelector('[data-testid="composer-editor"]')`;
const BADGE = `document.querySelector('[data-prompt-stash-badge="true"]')`;
const DRAWER = `document.querySelector('[data-composer-stash-drawer="true"]')`;
const STASH = `localStorage.getItem("t3code:prompt-stash:v2")`;

const mountedEditor = async (
  running: ElectronApplication,
  partition: string,
  hasShell: () => boolean,
  visit: "first visit" | "second visit" | "after restart" | "on return",
) => {
  await authPrimary.waitForChatMounted(running, partition);
  await chatWhen<boolean>(
    running,
    `Boolean(${EDITOR}?.isContentEditable && ${EDITOR}.getClientRects().length)`,
    (editable) => editable && hasShell(),
    `Waiting for editor and shell subscription: ${visit}`,
  );
  return running.evaluate(({ session, webContents }, expected) => {
    const pages = webContents
      .getAllWebContents()
      .filter(
        (page) =>
          page.session !== session.defaultSession &&
          page.getURL().startsWith("lazurio-app://shell/"),
      );
    const [chat] = pages;
    if (pages.length !== 1 || !chat || chat.session !== session.fromPartition(expected)) {
      throw new Error("Missing unique Chat document in the expected account partition");
    }
    return chat.id;
  }, partition);
};

const signOutOfChat = async (running: ElectronApplication, id: number) => {
  await authPrimary.signOut(running);
  // A detached view alone does not prove that the old document was destroyed.
  await expect
    .poll(() => running.evaluate(({ webContents }, previous) => !webContents.fromId(previous), id))
    .toBe(true);
  assert.isFalse(await authPrimary.hasChatView(running));
};

const stashPrompt = async (running: ElectronApplication, id: number, prompt: string) => {
  await inChat(running, "focus");
  await inChat(running, `(${EDITOR}.click(), ${EDITOR}.focus(), true)`);
  await running.evaluate(
    async ({ webContents }, input) => {
      const chat = webContents.fromId(input.id);
      if (!chat) throw new Error("Missing Chat editor");
      await chat.insertText(input.prompt);
    },
    { id, prompt },
  );
  await chatWhen<boolean>(
    running,
    `${EDITOR}?.textContent.trim() === ${JSON.stringify(prompt)}`,
    Boolean,
  );
  const platform = await inChat(running, "window.lazurioDesktopHost.getClientPlatform()");
  assert.isTrue(platform === "darwin" || platform === "win32" || platform === "linux");
  await running.evaluate(
    ({ webContents }, { target, mac }) => {
      const chat = webContents.fromId(target);
      if (!chat) throw new Error("Missing Chat editor");
      const modifiers: Array<"meta" | "control"> = mac ? ["meta"] : ["control"];
      chat.sendInputEvent({ type: "keyDown", keyCode: "S", modifiers });
      chat.sendInputEvent({ type: "keyUp", keyCode: "S", modifiers });
    },
    { target: id, mac: platform === "darwin" },
  );
  await chatWhen<boolean>(
    running,
    `Boolean(${BADGE}?.getClientRects().length && ${EDITOR}?.textContent.trim() === "" &&
      ${STASH}?.includes(${JSON.stringify(prompt)}))`,
    Boolean,
  );
};

// Keep prompts, storage and DOM text out of assertion failures, including failed polls.
const stashSummary = Schema.decodeUnknownSync(
  Schema.Struct({
    ownStored: Schema.Number,
    ownListed: Schema.Number,
    foreignStored: Schema.Boolean,
    foreignVisible: Schema.Boolean,
  }),
);
const checkStash = async (
  running: ElectronApplication,
  own: string,
  foreign: string,
  fresh = false,
) => {
  if (await inChat(running, `!!${BADGE}?.getClientRects().length`)) {
    await inChat(running, `(${DRAWER}?.getClientRects().length || ${BADGE}.click(), true)`);
    await chatWhen<boolean>(
      running,
      `!!${DRAWER}?.querySelector('[data-stash-restore]')?.getClientRects().length`,
      Boolean,
    );
  }
  const summary = stashSummary(
    await inChat(
      running,
      `(() => {
    const own = ${JSON.stringify(own)}, foreign = ${JSON.stringify(foreign)};
    const raw = ${STASH};
    let entries;
    try { entries = raw === null ? [] : JSON.parse(raw)?.state?.entries; } catch { return null; }
    if (!Array.isArray(entries) || !entries.every(item => typeof item?.prompt === "string")) return null;
    const rows = Array.from(${DRAWER}?.querySelectorAll('[data-stash-restore]') ?? [])
      .filter(row => row.getClientRects().length).map(row => row.textContent.trim());
    return {
      ownStored: entries.filter(item => item.prompt === own).length,
      ownListed: rows.filter(text => text === own).length,
      foreignStored: raw?.includes(foreign) ?? false,
      foreignVisible: rows.some(text => text.includes(foreign)) || document.body.innerText.includes(foreign),
    };
  })()`,
    ),
  );
  assert.isFalse(summary.foreignStored, "Foreign prompt in account storage");
  assert.isFalse(summary.foreignVisible, "Foreign prompt in Chat");
  if (fresh) {
    assert.strictEqual(summary.ownStored, 1);
    assert.strictEqual(summary.ownListed, 1);
  }
  return `stored=${summary.ownStored}, listed=${summary.ownListed}`;
};

beforeAll(async () => {
  authPrimary = await startFakeAuth({ realmPath: "/realms/workspace" });
  authOtherIssuer = await startFakeAuth({ realmPath: "/realms/other-issuer" });
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  authPrimary.setRefreshStatus(200);
  authOtherIssuer.setRefreshStatus(200);
});

afterAll(async () => {
  for (const dir of temporaryDirs) removeUserData(dir);
  await authPrimary.close();
  await authOtherIssuer.close();
});

describe("Chat's local data and the Lazurio account (Q23 K1.1)", () => {
  it("keeps account A's search from account B, keeps Chat closed while signed out, and leaves legacy persist:lazurio-chat untouched", async () => {
    const userData = newUserData();
    // Pre-seed a synthetic legacy shared partition sentinel to prove it is never opened or altered.
    const legacyDir = NodePath.join(userData, "Partitions", "lazurio-chat");
    const legacySentinel = NodePath.join(legacyDir, "sentinel.txt");
    NodeFS.mkdirSync(legacyDir, { recursive: true });
    NodeFS.writeFileSync(legacySentinel, "legacy-untouched", "utf8");
    const legacyBefore = NodeFS.readdirSync(legacyDir).toSorted();

    let running = await launch({ userData, issuer: authPrimary.issuer });
    // Before sign-in, no Chat document may be mounted.
    await expectAccount(running, "signed-out");
    assert.isFalse(await authPrimary.hasChatView(running));

    const partitionA = await authPrimary.signIn(running, "q23-a");
    await authPrimary.waitForChatMounted(running, partitionA);
    await search(running, MARK);
    // A's own Chat keeps and offers it.
    await chatWhen<ReadonlyArray<string>>(running, HISTORY, (queries) => queries.includes(MARK));
    await chatWhen<boolean>(running, RECENT, Boolean);

    // Plain sign-out closes Chat completely.
    await authPrimary.signOut(running);
    await expect.poll(() => authPrimary.hasChatView(running)).toBe(false);

    // Account B signs in: B gets its own partition; nothing of A's is in B's storage or UI.
    const partitionB = await authPrimary.signIn(running, "q23-b");
    assert.notStrictEqual(partitionB, partitionA);
    await authPrimary.waitForChatMounted(running, partitionB);
    await chatWhen<boolean>(running, `${SEARCH} !== null`, Boolean);
    assert.notInclude((await inChat(running, HISTORY)) as ReadonlyArray<string>, MARK);
    assert.isFalse((await inChat(running, RECENT)) as boolean);

    // The same after a restart signed in as B (cold start verifies B live with Auth).
    await running.close();
    app = undefined;
    running = await launch({ userData, issuer: authPrimary.issuer });
    await expectAccount(running, "signed-in");
    await authPrimary.waitForChatMounted(running, partitionB);
    await chatWhen<boolean>(running, `${SEARCH} !== null`, Boolean);
    assert.notInclude((await inChat(running, HISTORY)) as ReadonlyArray<string>, MARK);
    assert.isFalse((await inChat(running, RECENT)) as boolean);

    // Legacy shared partition directory was never opened, copied, migrated, or deleted.
    assert.strictEqual(NodeFS.readFileSync(legacySentinel, "utf8"), "legacy-untouched");
    assert.deepStrictEqual(NodeFS.readdirSync(legacyDir).toSorted(), legacyBefore);

    // Return to A (recorded separately from A/B isolation).
    await authPrimary.signOut(running);
    await expect.poll(() => authPrimary.hasChatView(running)).toBe(false);
    await authPrimary.signIn(running, "q23-a");
    await authPrimary.waitForChatMounted(running, partitionA);
    await chatWhen<ReadonlyArray<string>>(running, HISTORY, (queries) => queries.includes(MARK));
  });

  it("isolates stashed prompts across sign-out, a cold restart and account return", async ({
    annotate,
  }) => {
    const userData = newUserData();
    const legacy = NodePath.join(userData, "Partitions", "lazurio-chat");
    const sentinel = NodePath.join(legacy, "sentinel.txt");
    NodeFS.mkdirSync(legacy, { recursive: true });
    NodeFS.writeFileSync(sentinel, "untouched");
    const before = NodeFS.statSync(legacy);
    const promptA = `stash-${NodeCrypto.randomBytes(12).toString("hex")}`;
    const promptB = `stash-${NodeCrypto.randomBytes(12).toString("hex")}`;
    assert.isTrue(promptA !== promptB);
    const project = await startFakeChatProject(newUserData(), [promptA, promptB]);
    const open = () => launch({ userData, issuer: authPrimary.issuer, project: project.env });
    try {
      let running = await open();
      await expectAccount(running, "signed-out");
      assert.isFalse(await authPrimary.hasChatView(running));
      project.beginVisit();
      const a = await authPrimary.signIn(running, "stash-a");
      const editorA = await mountedEditor(running, a, project.hasShell, "first visit");
      await stashPrompt(running, editorA, promptA);
      await checkStash(running, promptA, promptB, true);
      await signOutOfChat(running, editorA);

      project.beginVisit();
      const b = await authPrimary.signIn(running, "stash-b");
      assert.isTrue(b !== a);
      const editorB = await mountedEditor(running, b, project.hasShell, "second visit");
      await checkStash(running, promptB, promptA);
      await stashPrompt(running, editorB, promptB);
      await checkStash(running, promptB, promptA, true);
      await running.close();
      app = undefined;

      project.beginVisit();
      running = await open();
      await expectAccount(running, "signed-in");
      const restarted = await mountedEditor(running, b, project.hasShell, "after restart");
      // This fixture never changes the target assignment. Observe availability without
      // requiring restoration under an old or unproven assignment (#82).
      await annotate("B after restart: " + (await checkStash(running, promptB, promptA)));
      await signOutOfChat(running, restarted);

      project.beginVisit();
      await authPrimary.signIn(running, "stash-a");
      await mountedEditor(running, a, project.hasShell, "on return");
      await annotate("A on return: " + (await checkStash(running, promptA, promptB)));
      await running.close();
      app = undefined;
      assert.isAtLeast(project.activity.shells, 4);
      assert.strictEqual(project.activity.invalid, 0);
      assert.strictEqual(project.activity.dispatches, 0);
      assert.strictEqual(project.activity.promptMessages, 0);

      // Only inspect the legacy directory contents once both processes have exited.
      const after = NodeFS.statSync(legacy);
      assert.strictEqual(after.ino, before.ino);
      assert.strictEqual(after.mtimeMs, before.mtimeMs);
      assert.deepStrictEqual(NodeFS.readdirSync(legacy), ["sentinel.txt"]);
      assert.isTrue(NodeFS.readFileSync(sentinel, "utf8") === "untouched");
    } finally {
      await project.close();
    }
  });

  it("keeps Chat closed on offline cold start, isolates same sub across different issuers, and keeps the normal account free of recovery prompts", async () => {
    const userData = newUserData();

    // 1. Sign in as `same-sub` under authPrimary and save search history.
    let running = await launch({ userData, issuer: authPrimary.issuer });
    const partitionIssuer1 = await authPrimary.signIn(running, "same-sub");
    await authPrimary.waitForChatMounted(running, partitionIssuer1);
    await search(running, MARK);
    await chatWhen<ReadonlyArray<string>>(running, HISTORY, (queries) => queries.includes(MARK));
    await running.close();
    app = undefined;

    // 2. Cold start offline (Auth returns 503 on refresh): Chat must stay closed.
    authPrimary.setRefreshStatus(503);
    running = await launch({ userData, issuer: authPrimary.issuer });
    await expectAccount(running, "signed-in");
    assert.isFalse(await authPrimary.hasChatView(running));
    await noRecoveryPrompt(running);
    await running.close();
    app = undefined;
    authPrimary.setRefreshStatus(200);

    // 3. Same `sub` under a different issuer opens a distinct partition with zero data from issuer 1.
    const partitionIssuer2 = authOtherIssuer.partitionFor("same-sub");
    assert.notStrictEqual(partitionIssuer2, partitionIssuer1);
    running = await launch({ userData, issuer: authOtherIssuer.issuer });
    assert.isFalse(await authOtherIssuer.hasChatView(running));
    await authOtherIssuer.signIn(running, "same-sub");
    await authOtherIssuer.waitForChatMounted(running, partitionIssuer2);
    await chatWhen<boolean>(running, `${SEARCH} !== null`, Boolean);
    assert.notInclude((await inChat(running, HISTORY)) as ReadonlyArray<string>, MARK);
    await running.close();
    app = undefined;
  });

  it("reveals sign-in in the existing column only on a Chat request from Overview and handles cancellation", async () => {
    const server = NodeHttp.createServer((_request, reply) => {
      reply.writeHead(200, { "content-type": "text/html" });
      reply.end("<!doctype html><title>Overview</title><p>Overview</p>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    await using overviewServer = server;
    const address = overviewServer.address();
    if (!address || typeof address === "string") throw new Error("Missing Overview address");
    const running = await launch({
      userData: newUserData(),
      issuer: authPrimary.issuer,
      overview: `http://127.0.0.1:${address.port}/`,
      lang: "cs-CZ",
    });
    await expectAccount(running, "signed-out");
    const shell = await liveColumn(running);
    await localPage(running, `http://127.0.0.1:${address.port}/`, true);
    await noRecoveryPrompt(running);
    assert.isFalse(await columnVisible(running));
    assert.isFalse(await authPrimary.hasChatView(running));
    await running.evaluate(({ Menu }) => {
      const item = Menu.getApplicationMenu()
        ?.items.flatMap((entry) => entry.submenu?.items ?? [])
        .find((entry) => entry.label === "Chat…");
      if (!item) throw new Error("Missing Chat menu item");
      item.click();
    });
    // Playwright can send keys to a page even when another view has the keyboard.
    // Check Electron's focus before sending the first key.
    assert.isTrue(
      await running.evaluate(
        ({ webContents }) =>
          webContents.getFocusedWebContents()?.getURL() === "lazurio-app://shell/index.html",
      ),
      "Chat sign-in did not receive the keyboard",
    );
    await signInChoices(running, shell, true);

    // Cancel in the synthetic browser. Keep the handoff and callback out of diagnostics.
    const output = signInOutput(running.process().stdout);
    try {
      await shell.keyboard.press("Shift+Tab");
      await shell.keyboard.press("Enter");
      const offer = URL.parse(await output.nextAddress("system-browser", 1));
      if (!offer) throw new Error("Missing browser handoff");
      assert.isTrue(offer.origin === new URL(authPrimary.issuer).origin);
      const back = URL.parse(offer.searchParams.get("redirect_uri") ?? "");
      if (!back) throw new Error("Missing callback");
      assert.isTrue(back.protocol === "http:" && back.hostname === "127.0.0.1");
      back.searchParams.set("state", offer.searchParams.get("state") ?? "");
      back.searchParams.set("error", "access_denied");
      let status: number;
      try {
        // @effect-diagnostics-next-line globalFetch:off - Browser return to this test's loopback listener.
        const reply = await fetch(back, {
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        await reply.arrayBuffer();
        status = reply.status;
      } catch {
        throw new Error("Browser cancellation failed");
      }
      assert.strictEqual(status, 400);
      await shell.getByRole("alert").waitFor();
      await expectAccount(running, "signed-out");
      await signInChoices(running, shell, true);

      // Back through the first action and Copy status to Hide. Closing the column
      // must leave Overview usable without a mouse.
      for (let i = 0; i < 3; i++) await shell.keyboard.press("Shift+Tab");
      assert.isTrue(
        await shell
          .locator('[data-action="status-hide"]')
          .evaluate((button) => button.matches(":focus-visible")),
      );
      await shell.keyboard.press("Enter");
      await expect.poll(() => columnVisible(running)).toBe(false);
      assert.isTrue(
        await running.evaluate(
          ({ webContents }, url) => webContents.getFocusedWebContents()?.getURL() === url,
          `http://127.0.0.1:${address.port}/`,
        ),
      );
      assert.strictEqual(output.count(), 1);
    } finally {
      output.dispose();
    }
  });

  const signOutLegacy = async () => {
    const legacyUserData = newUserData();
    let running = await launch({
      userData: legacyUserData,
      issuer: authPrimary.issuer,
      nativeChat: false,
    });
    await noRecoveryPrompt(running);
    await authPrimary.signIn(running, "legacy-person");
    // Strip `sub` from sealed SessionRecord using Electron's own safeStorage in the app process.
    const sessionPath = NodePath.join(legacyUserData, "auth", "session.sealed");
    await running.evaluate(({ safeStorage }, filePath) => {
      const fs = process.getBuiltinModule("node:fs") as typeof NodeFS;
      const decoded = JSON.parse(safeStorage.decryptString(fs.readFileSync(filePath))) as Record<
        string,
        unknown
      >;
      delete decoded["sub"];
      fs.writeFileSync(filePath, safeStorage.encryptString(JSON.stringify(decoded)), {
        mode: 0o600,
      });
    }, sessionPath);
    await running.close();
    app = undefined;

    // The setup signed in with Chat off. Keep the profile intact for both restarts.
    const partitionsDir = NodePath.join(legacyUserData, "Partitions");

    running = await launch({
      userData: legacyUserData,
      issuer: authPrimary.issuer,
      nativeChat: false,
    });
    assert.strictEqual(await accountOf(await bar(running)), "signed-in");
    assert.isFalse(await authPrimary.hasChatView(running));
    await noRecoveryPrompt(running);
    await running.close();
    app = undefined;

    // With LAZURIO_APP_NATIVE_CHAT=true: Chat stays closed and opens zero Chat partitions.
    running = await launch({
      userData: legacyUserData,
      issuer: authPrimary.issuer,
      nativeChat: true,
    });
    await expectAccount(running, "signed-in");
    assert.isFalse(await authPrimary.hasChatView(running));
    const entriesAfterLegacyOn = NodeFS.existsSync(partitionsDir)
      ? NodeFS.readdirSync(partitionsDir)
      : [];
    assert.deepStrictEqual(
      entriesAfterLegacyOn.filter((name) => name.startsWith("lazurio-chat")),
      [],
    );
    const shell = await liveColumn(running);
    const prompt = shell.getByRole("status").filter({ hasText: "To open Chat" });
    assert.isTrue(await prompt.isVisible(), "missing instructions for reopening Chat");
    const signOut = shell
      .getByRole("region", { name: "Chat" })
      .getByRole("button", { name: "Sign out", exact: true });
    await shell.locator('[data-action="status-copy"]').focus();
    await shell.keyboard.press("Tab");
    assert.isTrue(await signOut.evaluate((button) => button.matches(":focus-visible")));
    await shell.keyboard.press("Enter");
    await expectAccount(running, "signed-out");
    await prompt.waitFor({ state: "detached" });
    assert.isFalse(await authPrimary.hasChatView(running));

    return { running, shell, legacyUserData };
  };

  it("restores both sign-in choices on a direct Chat launch after quitting between sign-out and sign-in", async () => {
    const before = await signOutLegacy();
    await before.shell.locator('[data-action="networks-sign-in-elsewhere"]').waitFor();
    await before.running.close();
    app = undefined;
    const running = await launch({ userData: before.legacyUserData, issuer: authPrimary.issuer });
    await expectAccount(running, "signed-out");
    const shell = await liveColumn(running);
    await signInChoices(running, shell, false);
    await returnToChat(running, shell);
  });

  it("offers a legacy session a way back to Chat only when enabled and waits for a verified return", async () => {
    const { running, shell } = await signOutLegacy();
    await returnToChat(running, shell);
  });

  const returnToChat = async (running: ElectronApplication, shell: Page) => {
    const partition = await authPrimary.signIn(running, "legacy-person", {
      start: () => shell.locator('[data-action="networks-sign-in-elsewhere"]').press("Enter"),
      finish: async (address) => {
        const input = shell.getByRole("textbox");
        await input.fill("https://invalid.example/");
        await input.press("Enter");
        await shell.locator("[data-return-wrong]").waitFor();
        assert.strictEqual(await accountOf(await bar(running)), "signed-out");
        assert.isFalse(await authPrimary.hasChatView(running));
        await input.fill(address).catch(() => {
          throw new Error("Filling the return address failed");
        });
        await input.press("Enter");
      },
    });
    await authPrimary.waitForChatMounted(running, partition);
    await noRecoveryPrompt(running);
  };
});
