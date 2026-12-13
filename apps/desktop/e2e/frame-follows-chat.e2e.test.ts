// End-to-end: the 0248 frame and the switcher follow the Environment of the thread open in Chat
// (Matěj, 2026-12-11). Chat reports it through its bridge (`reportActiveEnvironment`, Lazurio/t3code
// #361); the app keeps only a listed id, falls back to the right panel's Environment without one,
// and a choice in the switcher asks Chat to open that Environment (`onOpenEnvironmentRequest`). The
// choice waits for Chat's list (its first report) and the top bar says while Chat opens it.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's path.
import * as NodePath from "node:path";

import { afterEach, assert, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { removeUserData, temporaryUserData } from "./user-data.ts";

const OWN = "00000000-0000-4000-8000-0000000e0001";
const TEAM = "00000000-0000-4000-8000-0000000e0002";
const SERVICED = "00000000-0000-4000-8000-0000000e0003";

let app: ElectronApplication | undefined;
let userData: string | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  if (userData !== undefined) removeUserData(userData);
  userData = undefined;
});

// `inChat`: the window starts in Chat; otherwise Chat mounts only when the right panel opens.
// `openTimeoutMs`: how long a choice waits for Chat before the top bar says Chat did not open it.
const launch = (inChat = true, openTimeoutMs?: number) => {
  userData = temporaryUserData();
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  return _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, ".."), ...(inChat ? ["--show-native-chat"] : [])],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_NATIVE_CHAT: "true",
      ...(openTimeoutMs === undefined
        ? {}
        : { LAZURIO_APP_E2E_CHAT_OPEN_TIMEOUT_MS: String(openTimeoutMs) }),
      LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
        {
          id: OWN,
          kind: "work",
          baseHost: "env-own.e2e.lazurio.io",
          apps: ["launchpad", "t3code"],
          state: "active",
        },
        {
          id: TEAM,
          kind: "team",
          baseHost: "env-team.e2e.lazurio.io",
          apps: ["launchpad", "t3code"],
          state: "active",
        },
        {
          id: SERVICED,
          kind: "team",
          baseHost: "env-serviced.e2e.lazurio.io",
          apps: ["launchpad", "t3code"],
          state: "active",
          access: "service",
        },
      ]),
    },
  });
};

// A script's awaited result in a page once it has loaded: the top bar, or Chat's own page.
const inPage = async (
  running: ElectronApplication,
  where: "bar" | "chat",
  script: string,
): Promise<unknown> => {
  for (;;) {
    const result = await running.evaluate(
      async ({ session, webContents }, [target, code]) => {
        const chatSession = session.fromPartition("persist:lazurio-chat");
        const page = webContents
          .getAllWebContents()
          .find((each) =>
            target === "chat"
              ? each.session === chatSession && each.getURL() !== "" && !each.isLoading()
              : each.getURL().includes("view=unified-topbar") && !each.isLoading(),
          );
        if (page === undefined) return { found: false } as const;
        return {
          found: true,
          value: (await page.executeJavaScript(code, true)) as unknown,
        } as const;
      },
      [where, script] as const,
    );
    if (result.found) return result.value;
  }
};

// The bar's state once `ready` holds for it.
const barWhen = async (
  running: ElectronApplication,
  ready: (state: { name: string | null; tone: string | null }) => boolean,
) => {
  for (;;) {
    const state = (await inPage(
      running,
      "bar",
      `window.lazurio.shell.getState().then((state) => ({
        name: state.switcher?.current?.name ?? null,
        tone: state.frame?.tone ?? null,
      }))`,
    )) as { name: string | null; tone: string | null };
    if (ready(state)) return state;
  }
};

// What the unified window itself draws once `ready` holds: its background (the 0248 frame's
// colour) and the frame's label in the top bar's page, not the bar's state recomputed on request.
const drawnWhen = async (
  running: ElectronApplication,
  ready: (drawn: { background: string; label: string | null }) => boolean,
) => {
  for (;;) {
    const drawn = await running.evaluate(async ({ BaseWindow }) => {
      const isTopbar = (child: unknown): child is Electron.WebContentsView =>
        typeof child === "object" &&
        child !== null &&
        "webContents" in child &&
        (child as Electron.WebContentsView).webContents.getURL().includes("view=unified-topbar");
      const window = BaseWindow.getAllWindows().find((each) =>
        each.contentView.children.some(isTopbar),
      );
      const topbar = window?.contentView.children.find(isTopbar);
      if (window === undefined || topbar === undefined || topbar.webContents.isLoading())
        return null;
      const label = (await topbar.webContents.executeJavaScript(
        `document.querySelector(".unified-frame")?.textContent ?? null`,
        true,
      )) as string | null;
      return { background: window.getBackgroundColor().toLowerCase(), label };
    });
    if (drawn !== null && ready(drawn)) return drawn;
  }
};

const BLUE = "#3e63dd";
const RED = "#e5484d";

// The top bar's sentence about the switcher's choice Chat opens: its phase and text, or null.
const chatOpenNote = (running: ElectronApplication) =>
  inPage(
    running,
    "bar",
    `(() => {
      const note = document.querySelector("[data-chat-open]");
      return note === null
        ? null
        : { phase: note.getAttribute("data-chat-open"), text: note.textContent };
    })()`,
  ) as Promise<{ phase: string; text: string } | null>;

const noteWhen = async (
  running: ElectronApplication,
  ready: (note: { phase: string; text: string } | null) => boolean,
) => {
  for (;;) {
    const note = await chatOpenNote(running);
    if (ready(note)) return note;
  }
};

// Chooses the switcher's second row, as the person does with the arrow key and Enter.
const chooseNext = (running: ElectronApplication) =>
  inPage(
    running,
    "bar",
    `(async () => {
      await window.lazurio.shell.command({ _tag: "SwitcherToggle" });
      await window.lazurio.shell.command({ _tag: "SwitcherMove", by: 1 });
      await window.lazurio.shell.command({ _tag: "SwitcherChoose" });
      return true;
    })()`,
  );

const report = (running: ElectronApplication, environmentId: string | null) =>
  inPage(
    running,
    "chat",
    `(window.lazurioDesktopHost.reportActiveEnvironment(${JSON.stringify(environmentId)}), true)`,
  );

describe("the 0248 frame and the switcher with Chat's open thread", () => {
  it("follow the listed Environment Chat reports, and a choice asks Chat to open one", async () => {
    const running = await launch();
    app = running;
    // Before Chat reports anything: the right panel's Environment, the catalog's first, the
    // person's own Work Environment, so no frame.
    const before = await barWhen(running, (state) => state.name !== null);
    assert.isNull(before.tone);
    await drawnWhen(running, (drawn) => drawn.label === null);
    // Chat's thread is in the Team Environment: the bar names it and the window draws blue.
    await report(running, TEAM);
    const team = await barWhen(running, (state) => state.tone === "blue");
    assert.notStrictEqual(team.name, before.name);
    await drawnWhen(
      running,
      (drawn) => drawn.background === BLUE && /^(Shared|Sdílené)·/u.test(drawn.label ?? ""),
    );
    // Then in someone else's Environment: red, labelled as foreign.
    await report(running, SERVICED);
    const serviced = await barWhen(running, (state) => state.tone === "red");
    await drawnWhen(
      running,
      (drawn) =>
        drawn.background === RED &&
        /^(Someone else's Environment|Cizí Prostředí)·/u.test(drawn.label ?? ""),
    );
    const sameAs = (expected: typeof before) => (state: typeof before) =>
      state.name === expected.name && state.tone === expected.tone;
    // An id the catalog does not list is not kept: the panel's Environment shows again.
    await report(running, "00000000-0000-4000-8000-00000000dead");
    await barWhen(running, sameAs(before));
    await drawnWhen(running, (drawn) => drawn.label === null);
    // Back in the Team Environment, then no thread open: the panel's Environment again.
    await report(running, TEAM);
    await barWhen(running, sameAs(team));
    await drawnWhen(running, (drawn) => drawn.background === BLUE);
    await report(running, null);
    await barWhen(running, sameAs(before));
    await drawnWhen(running, (drawn) => drawn.label === null);
    // A choice in the switcher asks Chat to open exactly the Environment chosen.
    const idOf = new Map([
      [team.name, TEAM],
      [serviced.name, SERVICED],
      [before.name, OWN],
    ]);
    await inPage(
      running,
      "chat",
      `(window.__opened = [], window.lazurioDesktopHost.onOpenEnvironmentRequest((id) => window.__opened.push(id)), true)`,
    );
    await chooseNext(running);
    const chosen = await barWhen(running, (state) => state.name !== before.name);
    const expected = idOf.get(chosen.name);
    assert.isDefined(expected);
    for (;;) {
      const opened = (await inPage(running, "chat", "window.__opened")) as ReadonlyArray<string>;
      if (opened.length === 0) continue;
      assert.deepStrictEqual(opened, [expected]);
      break;
    }
    // The top bar says Chat is opening a thread there until Chat reports that Environment.
    const opening = await noteWhen(running, (note) => note !== null);
    assert.strictEqual(opening?.phase, "opening");
    assert.include(opening?.text ?? "", chosen.name ?? "");
    await report(running, expected ?? null);
    await noteWhen(running, (note) => note === null);
    // Choosing the Environment Chat already works in asks nothing of Chat, and says nothing; the
    // next choice of another one is the first request after it, so none came in between.
    const chooseNamed = (name: string | null) =>
      inPage(
        running,
        "bar",
        `(async () => {
          await window.lazurio.shell.command({ _tag: "SwitcherToggle" });
          await window.lazurio.shell.command({ _tag: "SwitcherType", query: ${JSON.stringify(name)} });
          await window.lazurio.shell.command({ _tag: "SwitcherChoose" });
          return true;
        })()`,
      );
    await chooseNamed(chosen.name);
    assert.isNull(await chatOpenNote(running));
    await chooseNamed(before.name);
    for (;;) {
      const opened = (await inPage(running, "chat", "window.__opened")) as ReadonlyArray<string>;
      if (opened.length === 1) continue;
      assert.deepStrictEqual(opened, [expected, OWN]);
      break;
    }
    const again = await noteWhen(running, (note) => note !== null);
    assert.strictEqual(again?.phase, "opening");
    // Chat still works in the first one and waits on the second: choosing the first again is the
    // latest choice, so it reaches Chat (ending that wait there) and nothing waits any more.
    await chooseNamed(chosen.name);
    for (;;) {
      const opened = (await inPage(running, "chat", "window.__opened")) as ReadonlyArray<string>;
      if (opened.length === 2) continue;
      assert.deepStrictEqual(opened, [expected, OWN, expected]);
      break;
    }
    await noteWhen(running, (note) => note === null);
  });

  it("keeps a choice made before Chat has its list, and sends it once Chat reports", async () => {
    const running = await launch(false);
    app = running;
    const before = await barWhen(running, (state) => state.name !== null);
    // Record, in the main process, Chat's reports and the open requests sent to any page, in the
    // order they happen: a report is recorded before the relay acts on it.
    await running.evaluate(({ ipcMain, session, webContents }) => {
      const log: Array<string> = [];
      (globalThis as { __chatLog?: Array<string> }).__chatLog = log;
      const chatSession = session.fromPartition("persist:lazurio-chat");
      ipcMain.prependListener("lazurio:chat-active-environment", (_event, argument: unknown) => {
        log.push(
          `report ${JSON.stringify((argument as { environmentId?: unknown }).environmentId)}`,
        );
      });
      const bar = webContents
        .getAllWebContents()
        .find((each) => each.getURL().includes("view=unified-topbar"));
      if (bar === undefined) throw new Error("no top bar");
      const prototype = Object.getPrototypeOf(bar) as { send: (...args: Array<unknown>) => void };
      const send = prototype.send;
      prototype.send = function (this: Electron.WebContents, ...args: Array<unknown>) {
        if (args[0] === "lazurio:chat-open-environment") {
          log.push(`open ${String(args[1])} ${this.session === chatSession ? "chat" : "other"}`);
        }
        send.apply(this, args);
      };
    });
    const chatLog = () =>
      running.evaluate(() => [...((globalThis as { __chatLog?: Array<string> }).__chatLog ?? [])]);
    const chatPages = () =>
      running.evaluate(
        ({ session, webContents }) =>
          webContents
            .getAllWebContents()
            .filter((each) => each.session === session.fromPartition("persist:lazurio-chat"))
            .length,
      );
    // No Chat yet: the choice has nobody to go to, and the top bar says Chat opens it.
    assert.strictEqual(await chatPages(), 0);
    await chooseNext(running);
    const chosen = await barWhen(running, (state) => state.name !== before.name);
    const opening = await noteWhen(running, (note) => note !== null);
    assert.strictEqual(opening?.phase, "opening");
    assert.include(opening?.text ?? "", chosen.name ?? "");
    assert.deepStrictEqual(await chatLog(), []);
    // Opening the right panel mounts Chat. Its page has its list once it reports first; only
    // then does the kept choice go to it, once.
    await inPage(
      running,
      "bar",
      `window.lazurio.shell.command({ _tag: "PanelToggle" }).then(() => true)`,
    );
    const log = await (async () => {
      for (;;) {
        const entries = await chatLog();
        if (entries.some((entry) => entry.startsWith("open "))) return entries;
      }
    })();
    const openAt = log.findIndex((entry) => entry.startsWith("open "));
    assert.isAbove(openAt, 0);
    assert.isTrue(log.slice(0, openAt).every((entry) => entry.startsWith("report ")));
    const sent = log[openAt]?.split(" ") ?? [];
    assert.strictEqual(sent[2], "chat");
    const expected = [OWN, TEAM, SERVICED].find((id) => id === sent[1]);
    assert.isDefined(expected);
    // Chat reports the Environment chosen: the sentence goes, and nothing more is sent.
    await report(running, expected ?? null);
    await noteWhen(running, (note) => note === null);
    await barWhen(running, (state) => state.name === chosen.name);
    assert.lengthOf(
      (await chatLog()).filter((entry) => entry.startsWith("open ")),
      1,
    );
  });

  it("says when Chat did not open a thread in the Environment chosen", async () => {
    // The tests' Chat has no project in any Environment, so it cannot start a thread there.
    const running = await launch(true, 1_500);
    app = running;
    const before = await barWhen(running, (state) => state.name !== null);
    await chooseNext(running);
    const chosen = await barWhen(running, (state) => state.name !== before.name);
    const failed = await noteWhen(running, (note) => note?.phase === "failed");
    assert.match(
      failed?.text ?? "",
      /^(Chat did not open a new thread in .+\. Try choosing it again\.|Chat nové vlákno v Prostředí .+ neotevřel\. Zkuste volbu znovu\.)$/u,
    );
    assert.include(failed?.text ?? "", chosen.name ?? "");
    // Only that sentence: nothing says a thread opens or opened.
    const notes = (await inPage(
      running,
      "bar",
      `[...document.querySelectorAll("[data-chat-open]")].map((note) => note.getAttribute("data-chat-open"))`,
    )) as ReadonlyArray<string>;
    assert.deepStrictEqual(notes, ["failed"]);
    assert.notMatch(failed?.text ?? "", /Opening|Otevírám/u);
  });
});
