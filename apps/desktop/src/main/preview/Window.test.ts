import * as Option from "effect/Option";
import { assert, describe, it } from "@effect/vitest";

import { unifiedWindowLayout } from "../UnifiedLayout.ts";
import { previewLayout, localRequest, localModule, previewOptions } from "./Window.ts";

describe("offline window without a remote page or Native Chat", () => {
  it("uses the full local view without claiming a status or a panel", () => {
    assert.isTrue(Option.isNone(previewOptions.remoteUrl));
    assert.notProperty(previewOptions, "nativeChat");
    const size = { width: 1280, height: 800 };
    const quiet = unifiedWindowLayout({ ...size, ...previewLayout() });
    assert.deepStrictEqual(quiet.local, { x: 0, y: 0, ...size });
    assert.isFalse(quiet.topbarVisible);
    assert.isFalse(quiet.panelVisible);
    assert.isFalse(quiet.chatVisible);
    const active = unifiedWindowLayout({ ...size, ...previewLayout(), labelShown: true });
    assert.isTrue(active.topbarVisible);
    assert.strictEqual(active.topbar.height, 46);
    assert.isFalse(active.panelVisible);
  });

  it("excludes the normal startup graph, helpers and other renderers from the build", () => {
    const source = "/example/apps/desktop/src/";
    for (const id of [
      "ui/preview/main.tsx",
      "ui/UnifiedTopBar.tsx",
      "ui/Bubble.tsx",
      "shared/agentBar.ts",
    ]) {
      assert.isTrue(localModule(source + id));
    }
    for (const id of [
      "main/main.ts",
      "preload/preload.ts",
      "ui/main.tsx",
      "ui/App.tsx",
      "ui/AgentDesktopWindow.tsx",
      "main/Helpers.ts",
      "main/AuthClient.ts",
    ]) {
      assert.isFalse(localModule(source + id));
    }
    for (const id of [
      "electron",
      "node:fs",
      "/example/node_modules/electron-updater/index.js",
      "/example/other.ts",
    ]) {
      assert.isFalse(localModule(id));
    }
  });

  it("allows only the two local documents and their bundled assets", () => {
    const entry = "lazurio-app://shell/index.html";
    assert.isTrue(localRequest(entry, "GET", "mainFrame"));
    assert.isTrue(localRequest(entry + "?view=unified-topbar", "GET", "mainFrame"));
    assert.isTrue(localRequest("lazurio-app://shell/assets/index-A2_c.js", "GET", "script"));
    assert.isTrue(localRequest("lazurio-app://shell/assets/index-K.css", "GET", "stylesheet"));
    for (const address of [
      "https://example.invalid/",
      "http://localhost/",
      "wss://example.invalid/",
      "file:///index.html",
      "lazurio-app://other/index.html",
      "lazurio-app://a@shell/index.html",
      entry + "?view=agent-desktop",
      entry + "#waiting",
      entry + "?x=1",
      "lazurio-app://shell/assets/%2e%2e/index.html",
      "lazurio-app://shell/assets/x.js",
    ]) {
      assert.isFalse(localRequest(address, "GET", "mainFrame"));
    }
    assert.isFalse(localRequest(entry, "POST", "mainFrame"));
    assert.isFalse(localRequest(entry, "GET", "subFrame"));
    assert.isFalse(localRequest(entry, "GET", "xhr"));
    assert.isFalse(localRequest("lazurio-app://shell/assets/x.js", "GET", "stylesheet"));
    assert.isFalse(localRequest("https://shell/assets/x.js", "GET", "script"));
  });
});
