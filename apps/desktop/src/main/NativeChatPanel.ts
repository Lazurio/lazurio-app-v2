import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Electron from "electron";

import { registerIsolatedLocalView } from "./Hardening.ts";
import { LOCAL_ENTRY } from "./LocalScheme.ts";
import type { NativeChatRelay } from "./NativeChatRelay.ts";
import { chatViewOptions } from "./NativeChatView.ts";

// Dedicated native window for the feature-flagged Lazurio Chat view: pinned strictly to
// `persist:lazurio-chat` via `chatViewOptions`, isolated from `persist:lazurio-remote` and
// `defaultSession`, serving the pinned Chat bundle from `dist-chat` with `chat-preload.cjs`.

const NATIVE_CHAT_PAGE = LOCAL_ENTRY;
const WIDTH = 1100;
const HEIGHT = 740;
const MIN_WIDTH = 390;
const MIN_HEIGHT = 420;
const BACKGROUND = "#111318";

export interface NativeChatPanelOptions {
  readonly preloadPath: string;
  readonly title: string;
  readonly parent: () => Option.Option<Electron.BaseWindow>;
  readonly relay: Pick<NativeChatRelay, "registerChatView" | "unregisterChatView">;
}

export interface NativeChatPanel {
  readonly open: () => void;
  readonly removeMenu: () => void;
  readonly visible: () => boolean;
}

export const make = Effect.fn("NativeChatPanel.make")(function* (options: NativeChatPanelOptions) {
  let current = Option.none<{
    readonly window: Electron.BaseWindow;
    readonly webContentsId: number;
  }>();

  const close = () => {
    if (Option.isSome(current)) {
      options.relay.unregisterChatView(current.value.webContentsId);
      if (!current.value.window.isDestroyed()) {
        current.value.window.destroy();
      }
    }
    current = Option.none();
  };
  yield* Effect.addFinalizer(() => Effect.sync(close));

  const open: NativeChatPanel["open"] = () => {
    if (Option.isSome(current) && !current.value.window.isDestroyed()) {
      const { window } = current.value;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      return;
    }
    const parent = Option.getOrUndefined(options.parent());
    const window = new Electron.BaseWindow({
      width: WIDTH,
      height: HEIGHT,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      ...(parent === undefined || parent.isDestroyed() ? {} : { parent }),
      show: false,
      title: options.title,
      backgroundColor: BACKGROUND,
    });
    window.removeMenu();
    const view = new Electron.WebContentsView(chatViewOptions(options.preloadPath));
    view.setBackgroundColor(BACKGROUND);
    registerIsolatedLocalView(view.webContents);
    const webContentsId = view.webContents.id;
    options.relay.registerChatView(view.webContents);

    const unregister = () => {
      options.relay.unregisterChatView(webContentsId);
    };
    view.webContents.once("destroyed", unregister);

    window.contentView.addChildView(view);
    const layout = () => {
      const { width, height } = window.contentView.getBounds();
      view.setBounds({ x: 0, y: 0, width, height });
    };
    layout();
    window.contentView.on("bounds-changed", layout);
    window.on("closed", () => {
      unregister();
      if (!view.webContents.isDestroyed()) view.webContents.close();
      current = Option.none();
    });
    current = Option.some({ window, webContentsId });
    view.webContents.once("did-finish-load", () => {
      if (window.isDestroyed()) return;
      window.show();
      window.focus();
    });
    void view.webContents.loadURL(NATIVE_CHAT_PAGE);
  };

  const removeMenu = () => {
    if (Option.isSome(current) && !current.value.window.isDestroyed()) {
      current.value.window.removeMenu();
    }
  };

  const visible = () =>
    Option.isSome(current) &&
    !current.value.window.isDestroyed() &&
    current.value.window.isVisible() &&
    !current.value.window.isMinimized();

  return { open, removeMenu, visible } satisfies NativeChatPanel;
});
