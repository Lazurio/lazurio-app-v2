// End-to-end (Q23 K1.1): what one Lazurio account leaves in Chat is not there for another account
// signed in later in the same app profile.
// 1. Search history isolation on pinned Chat: account A searches in Chat's sidebar; pre-existing
//    legacy `Partitions/lazurio-chat` stays untouched and closed; after plain sign-out Chat stays
//    closed; account B's Chat neither reads nor offers A's search, also after a restart; A's
//    return is recorded separately.
// 2. Offline cold start and a different issuer with the same `sub`.
// 3. A restored session without `sub`: no prompt with Chat off. With Chat on, the person signs
//    out and back in from the status column. A refused return cannot open Chat.
// @effect-diagnostics-next-line nodeBuiltinImport:off - Checks legacy partition sentinel and sealed session in synthetic userData.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolves the app and test files on disk.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, describe, expect, it } from "@effect/vitest";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

import { startFakeAuth, type FakeAuthHarness } from "./fake-auth.ts";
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
    ...(nativeChat ? ["--show-native-chat"] : []),
    "--lang=en-US",
  ];
  const running = await _electron.launch({
    args,
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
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
  assert.strictEqual(await shell.locator("[data-chat-sign-in]").count(), 0);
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
      { timeout: 15_000, interval: 100 },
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

  it("offers a legacy session a way back to Chat only when enabled and waits for a verified return", async () => {
    const legacyUserData = newUserData();
    let running = await launch({
      userData: legacyUserData,
      issuer: authPrimary.issuer,
      nativeChat: false,
    });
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

    const partition = await authPrimary.signIn(running, "legacy-person", {
      start: () => shell.locator('[data-action="networks-sign-in-elsewhere"]').press("Enter"),
      finish: async (address) => {
        const input = shell.getByRole("textbox");
        await input.fill("https://invalid.example/");
        await input.press("Enter");
        await shell.locator("[data-return-wrong]").waitFor();
        assert.strictEqual(await accountOf(await bar(running)), "signed-out");
        assert.isFalse(await authPrimary.hasChatView(running));
        await input.fill(address);
        await input.press("Enter");
      },
    });
    await authPrimary.waitForChatMounted(running, partition);
    await noRecoveryPrompt(running);
  });
});
