// End-to-end: proves Native Chat is completely inert when LAZURIO_APP_NATIVE_CHAT is off
// (default), and when enabled opens strictly inside isolated persist:lazurio-chat with only the
// narrow 5-channel window.lazurioChat preload, human-friendly Environment picker (zero manual
// IDs/URLs or technical jargon), and renders all states across cs/en, light/dark, desktop/narrow
// viewports, and prefers-reduced-motion.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test checks userData and writes optional screenshots.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves app and screenshot paths.
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { columnPage, localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const FIXTURE_STATES = [
  "empty",
  "available",
  "pairing",
  "connected",
  "re-pairing",
  "outage",
  "needs-sign-in-scope",
  "needs-sign-in-signed-out",
  "refused",
  "pending-wipe",
  "threads-load-failed",
  "older-threads",
  "snapshot-truncated",
  "worst",
  "unavailable",
] as const;

const createdApps: Array<ElectronApplication> = [];
const createdDirs: Array<string> = [];

afterAll(async () => {
  for (const app of createdApps) {
    await app.close().catch(() => {});
  }
  for (const dir of createdDirs) {
    removeUserData(dir);
  }
});

describe("Native Chat feature flag and isolated window (E2E)", () => {
  it("leaves partitions, preload, IPC, and startup completely unchanged when LAZURIO_APP_NATIVE_CHAT is off", async () => {
    const userData = temporaryUserData();
    createdDirs.push(userData);
    const env = { ...process.env };
    delete env["LAZURIO_APP_NATIVE_CHAT"];
    delete env["ELECTRON_RUN_AS_NODE"];
    const app = await _electron.launch({
      args: [NodePath.resolve(import.meta.dirname, ".."), "--show-native-chat"],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: { ...env, LAZURIO_APP_E2E: "true", LAZURIO_APP_E2E_USER_DATA: userData },
    });
    createdApps.push(app);
    const column = await columnPage(app);

    // Main shell preload never exposes window.lazurioChat.
    const hasChatBridge = await column.evaluate(() => "lazurioChat" in window);
    assert.isFalse(hasChatBridge);

    // No native-chat webContents, zero lazurio:chat-* IPC handlers, no Chat menu item, and no partition.
    const mainCheck = await app.evaluate(({ ipcMain, Menu, webContents }) => {
      const urls = webContents.getAllWebContents().map((wc) => wc.getURL());
      const handlers = [
        ...((
          ipcMain as unknown as { readonly _invokeHandlers?: ReadonlyMap<string, unknown> }
        )._invokeHandlers?.keys() ?? []),
      ];
      const menuLabels: Array<string> = [];
      const walk = (items: ReadonlyArray<Electron.MenuItem>) => {
        for (const item of items) {
          if (item.label !== "") menuLabels.push(item.label);
          if (item.submenu !== undefined && item.submenu !== null) walk(item.submenu.items);
        }
      };
      const appMenu = Menu.getApplicationMenu();
      if (appMenu !== null) walk(appMenu.items);
      return {
        urls,
        hasNativeChatView: urls.some((url) => url.includes("view=native-chat")),
        chatHandlers: handlers.filter((channel) => channel.startsWith("lazurio:chat-")),
        chatMenuLabels: menuLabels.filter((label) => /chat/iu.test(label)),
      };
    });
    assert.isFalse(mainCheck.hasNativeChatView);
    assert.deepStrictEqual(mainCheck.chatHandlers, []);
    assert.deepStrictEqual(mainCheck.chatMenuLabels, []);

    const chatPartitionDir = NodePath.join(userData, "Partitions", "lazurio-chat");
    assert.isFalse(NodeFS.existsSync(chatPartitionDir));

    await app.close();
  });

  it("opens isolated persist:lazurio-chat view with only window.lazurioChat when LAZURIO_APP_NATIVE_CHAT=true, uses known Environments picker, and renders all states cleanly", async () => {
    const userData = temporaryUserData();
    createdDirs.push(userData);
    const env = { ...process.env };
    delete env["ELECTRON_RUN_AS_NODE"];
    const app = await _electron.launch({
      args: [NodePath.resolve(import.meta.dirname, ".."), "--show-native-chat"],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: {
        ...env,
        LAZURIO_APP_E2E: "true",
        LAZURIO_APP_E2E_USER_DATA: userData,
        LAZURIO_APP_NATIVE_CHAT: "true",
        // One Environment as Lazurio Auth's read would describe it.
        LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
          {
            id: "00000000-0000-4000-8000-0000000e0001",
            kind: "work",
            baseHost: "env-work-01.example.lazurio.io",
            apps: ["launchpad", "t3code"],
            state: "active",
          },
        ]),
      },
    });
    createdApps.push(app);
    const column = await columnPage(app);
    await localPage(app, "view=native-chat");

    // Regular shell column still never sees window.lazurioChat.
    assert.isFalse(await column.evaluate(() => "lazurioChat" in window));

    // Verify partition isolation, preload isolation, exact 5 IPC handlers, and Chat menu item.
    const isolation = await app.evaluate(async ({ ipcMain, Menu, session, webContents }) => {
      const allContents = webContents.getAllWebContents();
      const chatContents = allContents.find((wc) => wc.getURL().includes("view=native-chat"));
      if (chatContents === undefined) throw new Error("no Native Chat view");
      const remoteSession = session.fromPartition("persist:lazurio-remote");
      const defaultSession = session.defaultSession;
      const chatSession = chatContents.session;
      const chatPath = chatSession.getStoragePath();
      const remotePath = remoteSession.getStoragePath();
      const defaultPath = defaultSession.getStoragePath();

      const nonChatInChatPartition = allContents
        .filter((wc) => wc !== chatContents)
        .some((wc) => wc.session === chatSession);

      const chatHandlers = [
        ...((
          ipcMain as unknown as { readonly _invokeHandlers?: ReadonlyMap<string, unknown> }
        )._invokeHandlers?.keys() ?? []),
      ]
        .filter((channel) => channel.startsWith("lazurio:chat-"))
        .sort();

      const menuLabels: Array<string> = [];
      const walk = (items: ReadonlyArray<Electron.MenuItem>) => {
        for (const item of items) {
          if (item.label !== "") menuLabels.push(item.label);
          if (item.submenu !== undefined && item.submenu !== null) walk(item.submenu.items);
        }
      };
      const appMenu = Menu.getApplicationMenu();
      if (appMenu !== null) walk(appMenu.items);

      const globals = (await chatContents.executeJavaScript(
        `(async () => {
          const hasLazurio = typeof window.lazurio !== "undefined";
          const hasLazurioChat = typeof window.lazurioChat === "object" && window.lazurioChat !== null;
          const chatKeys = hasLazurioChat ? Object.keys(window.lazurioChat).sort() : [];
          const initial = hasLazurioChat ? await window.lazurioChat.getState() : null;
          return { hasLazurio, hasLazurioChat, chatKeys, initial };
        })()`,
      )) as {
        hasLazurio: boolean;
        hasLazurioChat: boolean;
        chatKeys: Array<string>;
        initial: {
          environments: ReadonlyArray<{
            environmentId: string;
            name: string;
            organization?: string;
          }>;
          connections: ReadonlyArray<unknown>;
        };
      };

      return {
        distinctFromRemote: chatSession !== remoteSession && chatPath !== remotePath,
        distinctFromDefault: chatSession !== defaultSession && chatPath !== defaultPath,
        chatPathEndsWithChat:
          typeof chatPath === "string" && chatPath.replaceAll("\\", "/").endsWith("/lazurio-chat"),
        nonChatInChatPartition,
        chatHandlers,
        hasChatMenuItem: menuLabels.some((label) => /chat/iu.test(label)),
        globals,
      };
    });

    assert.isTrue(isolation.distinctFromRemote);
    assert.isTrue(isolation.distinctFromDefault);
    assert.isTrue(isolation.chatPathEndsWithChat);
    assert.isFalse(isolation.nonChatInChatPartition);
    assert.deepStrictEqual(isolation.chatHandlers, [
      "lazurio:chat-connect",
      "lazurio:chat-disconnect",
      "lazurio:chat-send-message",
      "lazurio:chat-state",
      "lazurio:chat-subscribe-thread",
    ]);
    assert.isTrue(isolation.hasChatMenuItem);
    assert.isFalse(isolation.globals.hasLazurio);
    assert.isTrue(isolation.globals.hasLazurioChat);
    assert.deepStrictEqual(isolation.globals.chatKeys, [
      "connect",
      "disconnect",
      "getState",
      "sendMessage",
      "subscribeThread",
    ]);
    assert.deepStrictEqual(isolation.globals.initial, {
      environments: [
        { environmentId: "00000000-0000-4000-8000-0000000e0001", name: "Env work 01" },
      ],
      connections: [],
    });

    // Live IPC behavioral test: known Environments picker shows zero manual ID/URL inputs, zero
    // raw t3code.* URLs, and zero "Generace přihlášení" / "Credential generation" labels. Clicking
    // Connect on the known Environment surfaces the signed-out card with human error copy; clicking
    // Remove returns it cleanly to the available Environments list.
    const liveBehavior = await app.evaluate(async ({ webContents }) => {
      const contents = webContents
        .getAllWebContents()
        .find((wc) => wc.getURL().includes("view=native-chat"));
      if (contents === undefined) throw new Error("no Native Chat view");
      return (await contents.executeJavaScript(
        `(async () => {
          const waitFor = async (fn, ms = 3000) => {
            const start = performance.now();
            while (performance.now() - start < ms) {
              const res = fn();
              if (res) return res;
              await new Promise((r) => setTimeout(r, 25));
            }
            throw new Error("timed out waiting for DOM state");
          };
          await waitFor(() => document.querySelector('[data-testid="native-chat-connect-00000000-0000-4000-8000-0000000e0001"]') !== null);
          const hasManualEnvInput = document.querySelector('[data-testid="native-chat-env-input"]') !== null;
          const hasManualOriginInput = document.querySelector('[data-testid="native-chat-origin-input"]') !== null;
          const initialText = document.body.textContent ?? "";

          document.querySelector('[data-testid="native-chat-connect-00000000-0000-4000-8000-0000000e0001"]').click();
          await waitFor(() => document.querySelector('[data-phase="needs-sign-in"]') !== null);
          const cardText = document.body.textContent ?? "";
          const alertText = document.querySelector('[data-testid="native-chat-action-error"]')?.textContent ?? "";
          const phase = document.querySelector('[data-environment-id="00000000-0000-4000-8000-0000000e0001"]')?.getAttribute("data-phase");

          document.querySelector('[data-testid="native-chat-disconnect-00000000-0000-4000-8000-0000000e0001"]').click();
          await waitFor(() => document.querySelector('[data-testid="native-chat-connect-00000000-0000-4000-8000-0000000e0001"]') !== null);
          const stateAfterRemove = await window.lazurioChat.getState();

          return {
            hasManualEnvInput,
            hasManualOriginInput,
            initialText,
            cardText,
            alertText,
            phase,
            connectionsAfterRemove: stateAfterRemove.connections,
          };
        })()`,
      )) as {
        hasManualEnvInput: boolean;
        hasManualOriginInput: boolean;
        initialText: string;
        cardText: string;
        alertText: string;
        phase: string | null;
        connectionsAfterRemove: ReadonlyArray<unknown>;
      };
    });
    assert.isFalse(liveBehavior.hasManualEnvInput);
    assert.isFalse(liveBehavior.hasManualOriginInput);
    assert.notInclude(liveBehavior.initialText, "t3code.");
    assert.notInclude(liveBehavior.cardText, "t3code.");
    assert.notInclude(liveBehavior.cardText, "Generace přihlášení");
    assert.notInclude(liveBehavior.cardText, "Credential generation");
    assert.notInclude(liveBehavior.alertText, "native chat bridge error:");
    assert.strictEqual(liveBehavior.phase, "needs-sign-in");
    assert.deepStrictEqual(liveBehavior.connectionsAfterRemove, []);

    // Interactive NativeChatWindow rejection/removal test: rejected subscribeThread & sendMessage
    // preserve drafts and keep thread-1 selected; failed wipe retains warning card with Admin
    // contact guidance; clean wipe removes it and returns the Environment to available list.
    const interactiveBehavior = await app.evaluate(async ({ webContents }) => {
      const contents = webContents
        .getAllWebContents()
        .find((wc) => wc.getURL().includes("view=native-chat"));
      if (contents === undefined) throw new Error("no Native Chat view");
      await contents.loadURL(
        "lazurio-app://shell/index.html?view=native-chat-fixtures&state=interactive-reject&lang=en",
      );
      return (await contents.executeJavaScript(
        `(async () => {
          const setVal = (el, val) => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
            setter.call(el, val);
            el.dispatchEvent(new Event("input", { bubbles: true }));
          };
          const waitFor = async (fn, label, ms = 3000) => {
            const start = performance.now();
            while (performance.now() - start < ms) {
              const res = fn();
              if (res) return res;
              await new Promise((r) => setTimeout(r, 25));
            }
            throw new Error("timed out waiting for: " + label + " (html=" + document.body.innerHTML.slice(0, 200) + ")");
          };
          const envId = "env-interactive-01.example";
          await waitFor(() => document.querySelector('[data-environment-id="' + envId + '"]') !== null, "card-loaded");

          // 1. No manual thread-ID input exists; clicking an unsubscribed thread triggers
          // subscribeThread, which rejects and keeps Quarterly planning selected.
          const hasManualThreadInput = document.querySelector('[data-testid^="native-chat-thread-input-"]') !== null;
          const releaseThreadBtn = document.querySelector('[data-testid="native-chat-thread-' + envId + '-thread-release"]');
          await waitFor(() => releaseThreadBtn !== null && !releaseThreadBtn.disabled, "release-thread-enabled");
          releaseThreadBtn.click();
          await waitFor(
            () => (document.querySelector('[data-testid="native-chat-action-error"]')?.textContent ?? "").includes("Could not reach") && !releaseThreadBtn.disabled,
            "thread-subscribe-alert",
          );
          const selectedChipAfterReject = document.querySelector('[aria-pressed="true"]')?.textContent ?? null;

          // 2. Load older threads -> brings in a duplicate-titled older thread, disambiguated
          // with localized timestamp (never raw threadId); search + clear search works cleanly.
          const loadOlderBtn = document.querySelector('[data-testid="native-chat-load-older-' + envId + '"]');
          await waitFor(() => loadOlderBtn !== null && !loadOlderBtn.disabled, "load-older-enabled");
          loadOlderBtn.click();
          await waitFor(
            () => document.querySelector('[data-testid="native-chat-thread-' + envId + '-thread-older-settled"]') !== null,
            "older-thread-loaded",
          );
          const dupLabel1 = document.querySelector('[data-testid="native-chat-thread-' + envId + '-thread-plan"]')?.textContent ?? "";
          const dupLabel2 = document.querySelector('[data-testid="native-chat-thread-' + envId + '-thread-older-settled"]')?.textContent ?? "";

          const searchInput = document.querySelector('[data-testid="native-chat-search-input-' + envId + '"]');
          setVal(searchInput, "Quarterly");
          const searchSubmit = document.querySelector('[data-testid="native-chat-search-submit-' + envId + '"]');
          await waitFor(() => !searchSubmit.disabled, "search-submit-enabled");
          searchSubmit.click();
          await waitFor(
            () => document.querySelector('[data-testid="native-chat-search-results-' + envId + '"]') !== null,
            "search-results-shown",
          );
          const searchResultText = document.querySelector('[data-testid="native-chat-search-results-' + envId + '"]')?.textContent ?? "";
          const clearSearchBtn = document.querySelector('[data-testid="native-chat-search-clear-' + envId + '"]');
          await waitFor(() => clearSearchBtn !== null && !clearSearchBtn.disabled, "clear-search-enabled");
          clearSearchBtn.click();
          await waitFor(
            () => document.querySelector('[data-testid="native-chat-search-results-' + envId + '"]') === null,
            "search-cleared",
          );

          // 3. Rejected sendMessage preserves message draft.
          const msgInput = document.querySelector('[data-testid="native-chat-message-input-' + envId + '"]');
          setVal(msgInput, "unsent draft during outage");
          const sendBtn = document.querySelector('[data-testid="native-chat-send-' + envId + '"]');
          await waitFor(() => !sendBtn.disabled, "sendBtn-enabled");
          sendBtn.click();
          await waitFor(
            () => (document.querySelector('[data-testid="native-chat-action-error"]')?.textContent ?? "").includes("Could not reach") && !sendBtn.disabled,
            "sendBtn-alert",
          );
          const msgDraftAfterReject = msgInput.value;

          // 3. First disconnect fails with wipe-failed -> card remains with generalized warning.
          const discBtn = document.querySelector('[data-testid="native-chat-disconnect-' + envId + '"]');
          await waitFor(() => !discBtn.disabled, "discBtn-enabled-1");
          discBtn.click();
          await waitFor(() => document.querySelector('[data-testid="native-chat-wipe-failed-' + envId + '"]') !== null, "wipe-failed");
          const wipeWarningText = document.querySelector('[data-testid="native-chat-wipe-failed-' + envId + '"]')?.textContent ?? "";
          const cardPresentOnWipeFail = document.querySelector('[data-phase="idle"]') !== null;
          const buttonTextAfterWipeFail = document.querySelector('[data-testid="native-chat-disconnect-' + envId + '"]')?.textContent ?? null;

          // 4. Second disconnect succeeds -> card is removed and Environment returns to available list.
          const removeBtn = document.querySelector('[data-testid="native-chat-disconnect-' + envId + '"]');
          await waitFor(() => !removeBtn.disabled, "removeBtn-enabled-2");
          removeBtn.click();
          await waitFor(() => document.querySelector('[data-testid="native-chat-connect-' + envId + '"]') !== null, "available-after-remove");
          const cardPresentAfterCleanRemove = document.querySelector('[data-phase]') !== null;

          return {
            hasManualThreadInput,
            selectedChipAfterReject,
            dupLabel1,
            dupLabel2,
            searchResultText,
            msgDraftAfterReject,
            wipeWarningText,
            cardPresentOnWipeFail,
            buttonTextAfterWipeFail,
            cardPresentAfterCleanRemove,
          };
        })()`,
      )) as {
        hasManualThreadInput: boolean;
        selectedChipAfterReject: string | null;
        dupLabel1: string;
        dupLabel2: string;
        searchResultText: string;
        msgDraftAfterReject: string;
        wipeWarningText: string;
        cardPresentOnWipeFail: boolean;
        buttonTextAfterWipeFail: string | null;
        cardPresentAfterCleanRemove: boolean;
      };
    });
    assert.isFalse(interactiveBehavior.hasManualThreadInput);
    assert.strictEqual(interactiveBehavior.selectedChipAfterReject, "Quarterly planning");
    assert.notStrictEqual(interactiveBehavior.dupLabel1, interactiveBehavior.dupLabel2);
    assert.include(interactiveBehavior.dupLabel1, "Quarterly planning · ");
    assert.include(interactiveBehavior.dupLabel2, "Quarterly planning · ");
    assert.notInclude(interactiveBehavior.dupLabel2, "thread-older-settled");
    assert.include(interactiveBehavior.searchResultText, "Quarterly planning");
    assert.notInclude(interactiveBehavior.searchResultText, "thread-older-settled");
    assert.strictEqual(interactiveBehavior.msgDraftAfterReject, "unsent draft during outage");
    assert.include(interactiveBehavior.wipeWarningText, "cannot be managed");
    assert.include(interactiveBehavior.wipeWarningText, "Organization's Admin");
    assert.notInclude(interactiveBehavior.wipeWarningText, "permissions");
    assert.isTrue(interactiveBehavior.cardPresentOnWipeFail);
    assert.strictEqual(interactiveBehavior.buttonTextAfterWipeFail, "Remove");
    assert.isFalse(interactiveBehavior.cardPresentAfterCleanRemove);

    // Verify all fixture states across cs/en, light/dark, desktop (1280) & narrow (390), and reduced motion.
    const shotsDir = process.env["LAZURIO_APP_E2E_SCREENSHOTS"];
    if (shotsDir !== undefined) NodeFS.mkdirSync(shotsDir, { recursive: true });

    const renderFixture = (
      state: string,
      lang: "cs" | "en",
      theme: "light" | "dark",
      width: number,
      reducedMotion: boolean,
    ) =>
      app.evaluate(
        async ({ BaseWindow, webContents }, params) => {
          const contents = webContents
            .getAllWebContents()
            .find((wc) => wc.getURL().includes("view=native-chat"));
          if (contents === undefined) throw new Error("no Native Chat view");
          const win = BaseWindow.getAllWindows().find((candidate) =>
            candidate.contentView.children.some(
              (child) => "webContents" in child && child.webContents === contents,
            ),
          );
          if (win !== undefined) {
            win.setContentSize(params.width, 760);
          }
          if (!contents.debugger.isAttached()) contents.debugger.attach();
          await contents.debugger.sendCommand("Emulation.setEmulatedMedia", {
            features: [
              { name: "prefers-color-scheme", value: params.dark ? "dark" : "light" },
              {
                name: "prefers-reduced-motion",
                value: params.reducedMotion ? "reduce" : "no-preference",
              },
            ],
          });
          await contents.loadURL(`lazurio-app://shell/index.html?${params.query}`);
          const check = (await contents.executeJavaScript(
            `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
              const root = document.querySelector("[data-native-chat-state]");
              const stateAttr = root?.getAttribute("data-native-chat-state") ?? null;
              const overflow = document.documentElement.scrollWidth > window.innerWidth;
              const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
              const bodyText = document.body.textContent ?? "";
              resolve({ stateAttr, overflow, reduced, bodyText, innerWidth: window.innerWidth, scrollWidth: document.documentElement.scrollWidth });
            })))`,
          )) as {
            stateAttr: string | null;
            overflow: boolean;
            reduced: boolean;
            bodyText: string;
            innerWidth: number;
            scrollWidth: number;
          };
          const png = params.capture
            ? (await contents.capturePage()).toPNG().toString("base64")
            : "";
          return { ...check, png };
        },
        {
          query: new URLSearchParams({
            view: "native-chat-fixtures",
            state,
            lang,
          }).toString(),
          dark: theme === "dark",
          width,
          reducedMotion,
          capture: shotsDir !== undefined,
        },
      );

    for (const lang of ["cs", "en"] as const) {
      for (const theme of ["light", "dark"] as const) {
        for (const state of FIXTURE_STATES) {
          const result = await renderFixture(state, lang, theme, 520, false);
          assert.strictEqual(result.stateAttr, state, `state ${state} (${lang}, ${theme})`);
          assert.isFalse(
            result.overflow,
            `horizontal overflow in ${state} (${lang}, ${theme}): ${result.scrollWidth} > ${result.innerWidth}`,
          );
          assert.notInclude(result.bodyText, "t3code.");
          assert.notInclude(result.bodyText, "Generace přihlášení");
          assert.notInclude(result.bodyText, "Credential generation");
          assert.notInclude(result.bodyText, "thread-plan");
          assert.notInclude(result.bodyText, "thread-release");
          if (state === "threads-load-failed") {
            if (lang === "cs") {
              assert.include(result.bodyText, "Seznam vláken se teď nepodařilo načíst");
              assert.notInclude(result.bodyText, "zatím nejsou žádná vlákna");
              assert.notInclude(result.bodyText, "0 vláken");
            } else {
              assert.include(result.bodyText, "Could not load the thread list right now");
              assert.notInclude(result.bodyText, "No threads in this Environment yet");
              assert.notInclude(result.bodyText, "0 threads");
            }
          }
          if (shotsDir !== undefined && result.png !== "") {
            NodeFS.writeFileSync(
              NodePath.join(shotsDir, `native-chat-${state}-${lang}-${theme}.png`),
              Buffer.from(result.png, "base64"),
            );
          }
        }
      }
    }

    // Explicitly verify narrow (390px) and wide (1280px) + prefers-reduced-motion: reduce on worst-case data.
    for (const width of [390, 1280] as const) {
      const result = await renderFixture("worst", "cs", "dark", width, true);
      assert.strictEqual(result.stateAttr, "worst");
      assert.isTrue(result.reduced);
      assert.isFalse(
        result.overflow,
        `horizontal overflow on worst-case cs dark at ${width}px: ${result.scrollWidth} > ${result.innerWidth}`,
      );
      if (shotsDir !== undefined && result.png !== "") {
        NodeFS.writeFileSync(
          NodePath.join(shotsDir, `native-chat-worst-cs-dark-${width}px-reduced.png`),
          Buffer.from(result.png, "base64"),
        );
      }
    }

    await app.close();
  });
});
