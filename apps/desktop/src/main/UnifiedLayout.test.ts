import { assert, describe, it } from "@effect/vitest";

import {
  NARROW_BREAKPOINT,
  NARROW_STATUS_WIDTH,
  PANEL_WIDTH,
  STATUS_COLUMN_WIDTH,
  TOPBAR_HEIGHT,
  unifiedLayout,
  unifiedWindowLayout,
} from "./UnifiedLayout.ts";

describe("the unified window's layout", () => {
  it("puts the top bar across the window and Chat below it while the panel is closed", () => {
    assert.deepStrictEqual(unifiedLayout({ width: 1440, height: 900 }, false), {
      topbar: { x: 0, y: 0, width: 1440, height: TOPBAR_HEIGHT },
      chat: { x: 0, y: TOPBAR_HEIGHT, width: 1440, height: 900 - TOPBAR_HEIGHT },
      panel: undefined,
    });
  });

  it("grows the top bar over Chat by its open bubble, within the window, and leaves Chat in place", () => {
    const layout = unifiedLayout({ width: 1440, height: 900 }, true, 0, 300);
    assert.deepStrictEqual(layout.topbar, { x: 0, y: 0, width: 1440, height: TOPBAR_HEIGHT + 300 });
    assert.strictEqual(layout.chat.y, TOPBAR_HEIGHT);
    assert.strictEqual(layout.panel?.y, TOPBAR_HEIGHT);
    assert.strictEqual(
      unifiedLayout({ width: 400, height: 200 }, false, 0, 480).topbar.height,
      200,
    );
  });

  it("puts the panel beside Chat in a wide window", () => {
    const layout = unifiedLayout({ width: 1440, height: 900 }, true);
    assert.deepStrictEqual(layout.chat, {
      x: 0,
      y: TOPBAR_HEIGHT,
      width: 1440 - PANEL_WIDTH,
      height: 900 - TOPBAR_HEIGHT,
    });
    assert.deepStrictEqual(layout.panel, {
      x: 1440 - PANEL_WIDTH,
      y: TOPBAR_HEIGHT,
      width: PANEL_WIDTH,
      height: 900 - TOPBAR_HEIGHT,
    });
  });

  it("gives the panel the full window width when Chat is not shown", () => {
    for (const width of [1440, NARROW_BREAKPOINT, 390]) {
      const layout = unifiedLayout({ width, height: 860 }, true, 0, 120, false);
      assert.deepStrictEqual(layout.topbar, { x: 0, y: 0, width, height: TOPBAR_HEIGHT + 120 });
      assert.deepStrictEqual(layout.chat, { x: 0, y: TOPBAR_HEIGHT, width: 0, height: 0 });
      assert.deepStrictEqual(layout.panel, {
        x: 0,
        y: TOPBAR_HEIGHT,
        width,
        height: 860 - TOPBAR_HEIGHT,
      });
    }
    const framed = unifiedLayout({ width: 1440, height: 860 }, true, 3, 0, false);
    assert.deepStrictEqual(framed.panel, {
      x: 3,
      y: 3 + TOPBAR_HEIGHT,
      width: 1434,
      height: 854 - TOPBAR_HEIGHT,
    });
    assert.strictEqual(
      unifiedLayout({ width: 1440, height: 860 }, false, 0, 0, false).panel,
      undefined,
    );
  });

  it.each([
    { case: "at the breakpoint", width: NARROW_BREAKPOINT, panel: 380 },
    { case: "in a phone's width", width: 390, panel: Math.floor(390 * 0.88) },
  ])("lays the panel over Chat's right side $case", ({ width, panel }) => {
    const layout = unifiedLayout({ width, height: 860 }, true);
    assert.deepStrictEqual(layout.chat, {
      x: 0,
      y: TOPBAR_HEIGHT,
      width,
      height: 860 - TOPBAR_HEIGHT,
    });
    assert.deepStrictEqual(layout.panel, {
      x: width - panel,
      y: TOPBAR_HEIGHT,
      width: panel,
      height: 860 - TOPBAR_HEIGHT,
    });
  });

  it("puts the panel beside Chat just above the breakpoint", () => {
    const layout = unifiedLayout({ width: NARROW_BREAKPOINT + 1, height: 860 }, true);
    assert.strictEqual(layout.chat.width + (layout.panel?.width ?? 0), NARROW_BREAKPOINT + 1);
  });

  it("leaves room for the 0248 frame around every view", () => {
    const layout = unifiedLayout({ width: 1440, height: 900 }, true, 3);
    assert.deepStrictEqual(layout.topbar, { x: 3, y: 3, width: 1434, height: TOPBAR_HEIGHT });
    assert.deepStrictEqual(layout.chat, {
      x: 3,
      y: 3 + TOPBAR_HEIGHT,
      width: 1434 - PANEL_WIDTH,
      height: 894 - TOPBAR_HEIGHT,
    });
    assert.deepStrictEqual(layout.panel, {
      x: 3 + 1434 - PANEL_WIDTH,
      y: 3 + TOPBAR_HEIGHT,
      width: PANEL_WIDTH,
      height: 894 - TOPBAR_HEIGHT,
    });
  });

  it.each([
    { case: "lower than the top bar", window: { width: 800, height: 20 } },
    { case: "of no size", window: { width: 0, height: 0 } },
    { case: "of fractional pixels", window: { width: 1000.6, height: 700.4 } },
  ])("never gives a negative or fractional size in a window $case", ({ window }) => {
    for (const [open, inset] of [
      [false, 0],
      [true, 0],
      [true, 3],
    ] as const) {
      const layout = unifiedLayout(window, open, inset);
      for (const bounds of [layout.topbar, layout.chat, layout.panel]) {
        if (bounds === undefined) continue;
        for (const value of Object.values(bounds)) {
          assert.isTrue(Number.isInteger(value) && value >= 0, JSON.stringify(bounds));
        }
      }
    }
  });

  it("places the Status column beside the workspace at >= 640 px and full-width below 640 px", () => {
    const wide = unifiedWindowLayout({
      width: 1280,
      height: 800,
      chatShown: false,
      panelOpen: true,
      statusShown: true,
      labelShown: false,
    });
    assert.isTrue(wide.localVisible);
    assert.isFalse(wide.statusFullWidth);
    assert.deepStrictEqual(wide.local, { x: 0, y: 0, width: STATUS_COLUMN_WIDTH, height: 800 });
    assert.deepStrictEqual(wide.topbar, {
      x: STATUS_COLUMN_WIDTH,
      y: 0,
      width: 1280 - STATUS_COLUMN_WIDTH,
      height: TOPBAR_HEIGHT,
    });
    assert.deepStrictEqual(wide.panel, {
      x: STATUS_COLUMN_WIDTH,
      y: TOPBAR_HEIGHT,
      width: 1280 - STATUS_COLUMN_WIDTH,
      height: 800 - TOPBAR_HEIGHT,
    });

    const narrow = unifiedWindowLayout({
      width: NARROW_STATUS_WIDTH - 1,
      height: 760,
      chatShown: false,
      panelOpen: true,
      statusShown: true,
      labelShown: false,
    });
    assert.isTrue(narrow.localVisible);
    assert.isTrue(narrow.statusFullWidth);
    assert.isFalse(narrow.topbarVisible);
    assert.isFalse(narrow.panelVisible);
    assert.deepStrictEqual(narrow.local, {
      x: 0,
      y: 0,
      width: NARROW_STATUS_WIDTH - 1,
      height: 760,
    });
  });

  it("shows only the top bar over the full-width Status column when no page and no Chat exist", () => {
    const quiet = unifiedWindowLayout({
      width: 1000,
      height: 700,
      chatShown: false,
      panelOpen: false,
      statusShown: false,
      labelShown: false,
    });
    assert.isTrue(quiet.localVisible);
    assert.isFalse(quiet.topbarVisible);
    assert.deepStrictEqual(quiet.local, { x: 0, y: 0, width: 1000, height: 700 });

    const labeled = unifiedWindowLayout({
      width: 1000,
      height: 700,
      chatShown: false,
      panelOpen: false,
      statusShown: false,
      labelShown: true,
    });
    assert.isTrue(labeled.localVisible);
    assert.isTrue(labeled.topbarVisible);
    assert.deepStrictEqual(labeled.topbar, { x: 0, y: 0, width: 1000, height: TOPBAR_HEIGHT });
    assert.deepStrictEqual(labeled.local, {
      x: 0,
      y: TOPBAR_HEIGHT,
      width: 1000,
      height: 700 - TOPBAR_HEIGHT,
    });
  });
});
