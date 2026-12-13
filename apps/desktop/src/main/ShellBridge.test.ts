import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { decodeShellCommand, mayAskShell, type ShellAsk } from "./ShellBridge.ts";

const TOPBAR = 7;
const mainFrame = { url: "lazurio-app://shell/index.html?view=unified-topbar", parent: null };
const ask = (changes: Partial<ShellAsk> = {}): ShellAsk => ({
  sender: { id: TOPBAR, isDestroyed: () => false, mainFrame },
  senderFrame: mainFrame,
  ...changes,
});

describe("the shell's bridge", () => {
  it("answers the registered top bar's main frame at the app's own origin", () => {
    assert.isTrue(mayAskShell(new Set([TOPBAR]), ask()));
  });

  it.each([
    {
      case: "another local page of the app, which the window did not register",
      topbars: new Set<number>(),
      event: ask(),
    },
    {
      case: "a subframe of the top bar",
      topbars: new Set([TOPBAR]),
      event: ask({
        senderFrame: { url: "lazurio-app://shell/index.html", parent: mainFrame },
      }),
    },
    {
      case: "a frame that is not the sender's main frame",
      topbars: new Set([TOPBAR]),
      event: ask({ senderFrame: { url: "lazurio-app://shell/index.html", parent: null } }),
    },
    {
      case: "a page outside the app, at the top bar's place",
      topbars: new Set([TOPBAR]),
      event: (() => {
        const remote = { url: "https://launchpad.team-01.example.lazurio.io/", parent: null };
        return ask({ sender: { id: TOPBAR, mainFrame: remote }, senderFrame: remote });
      })(),
    },
    {
      case: "a top bar whose page ended",
      topbars: new Set([TOPBAR]),
      event: ask({ sender: { id: TOPBAR, isDestroyed: () => true, mainFrame } }),
    },
    {
      case: "no frame",
      topbars: new Set([TOPBAR]),
      event: ask({ senderFrame: null }),
    },
  ])("refuses $case", ({ topbars, event }) => {
    assert.isFalse(mayAskShell(topbars, event));
  });

  it.each([
    { _tag: "SwitcherToggle" },
    { _tag: "SwitcherClose" },
    { _tag: "SwitcherType", query: "prostredi" },
    { _tag: "SwitcherMove", by: 1 },
    { _tag: "SwitcherMove", by: -1 },
    { _tag: "SwitcherChoose" },
    { _tag: "PanelToggle" },
    { _tag: "Bubble", height: 240 },
    { _tag: "Bubble", height: 0 },
    { _tag: "Back" },
    { _tag: "Forward" },
    { _tag: "Reload" },
    { _tag: "ShowDownload" },
  ])("takes the command $_tag", (command) => {
    assert.isTrue(Option.isSome(decodeShellCommand(command)));
  });

  it.each([
    {
      case: "an unknown command",
      command: { _tag: "OpenAddress", address: "https://example.com" },
    },
    { case: "a move by more than one row", command: { _tag: "SwitcherMove", by: 5 } },
    {
      case: "a search longer than a name",
      command: { _tag: "SwitcherType", query: "x".repeat(201) },
    },
    { case: "a Bubble without a numeric height", command: { _tag: "Bubble", height: "tall" } },
    { case: "no command", command: "SwitcherToggle" },
  ])("refuses $case", ({ command }) => {
    assert.isTrue(Option.isNone(decodeShellCommand(command)));
  });

  it.effect("removes legacy TABS_* channels from preload.ts and bridge.ts in favor of shell", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const srcRoot = path.resolve(import.meta.dirname, "..");
      const preload = yield* fileSystem.readFileString(path.join(srcRoot, "preload/preload.ts"));
      const bridge = yield* fileSystem.readFileString(path.join(srcRoot, "shared/bridge.ts"));

      for (const removed of [
        "TABS_CHANNEL",
        "TABS_CHANGED_CHANNEL",
        "TAB_COMMAND_CHANNEL",
        "lazurio:tabs",
        "lazurio:tab-command",
        "TabsView",
        "TabCommand",
        "TabsBridge",
      ]) {
        assert.notInclude(preload, removed);
        assert.notInclude(bridge, removed);
      }
      assert.include(preload, "SHELL_STATE_CHANNEL");
      assert.include(preload, "SHELL_STATE_CHANGED_CHANNEL");
      assert.include(preload, "SHELL_COMMAND_CHANNEL");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
