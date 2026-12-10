import * as Effect from "effect/Effect";

import * as Electron from "electron";

// The jump to an Environment (prototypes-lazurio Switcher.tsx): Cmd+Shift+E on a Mac, Ctrl+Shift+E
// elsewhere, E for Environment. The main process takes it before any page: in Chat, T3 Code binds
// it to its composer's effort and its terminal swallows it (LZD-0070, the shortcut's risk note).

export interface KeyInput {
  readonly type: string;
  readonly key: string;
  readonly control: boolean;
  readonly meta: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}

export interface ShortcutInput extends KeyInput {
  // The key's place on the keyboard, so a Czech or a Cyrillic layout gives the same key.
  readonly code: string;
  readonly isAutoRepeat: boolean;
}

export const isSwitcherShortcut = (input: ShortcutInput, mac: boolean): boolean =>
  input.type === "keyDown" &&
  !input.isAutoRepeat &&
  input.code === "KeyE" &&
  input.shift &&
  !input.alt &&
  (mac ? input.meta && !input.control : input.control && !input.meta);

// Every web contents the app creates from now on, Chat's, the tabs', the right panel's and the
// app's own pages, hands the shortcut to `onShortcut` and never to its page or the menu.
export const catchSwitcherShortcut = (mac: boolean, onShortcut: () => void) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listener = (_event: Electron.Event, contents: Electron.WebContents) => {
        contents.on("before-input-event", (event, input) => {
          if (!isSwitcherShortcut(input, mac)) return;
          event.preventDefault();
          onShortcut();
        });
      };
      Electron.app.on("web-contents-created", listener);
      return listener;
    }),
    (listener) => Effect.sync(() => Electron.app.off("web-contents-created", listener)),
  );
