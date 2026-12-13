import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

import {
  SHELL_COMMAND_CHANNEL,
  SHELL_STATE_CHANGED_CHANNEL,
  SHELL_STATE_CHANNEL,
  type DownloadNote,
  type ShellView,
} from "../shared/bridge.ts";

import type { EnvironmentSwitcher } from "./EnvironmentSwitcher.ts";
import { destinationOf } from "./Navigation.ts";

// The unified window's top bar and the main process (round 6, with Native Chat's flag only): the
// Environment switcher's and the right panel's state, and what the bar asks for. Only the bars the
// window registered get an answer, from their main frame at the app's own origin; never a remote
// page, the right panel or Chat. Nothing it says names an Environment's id, address or token.

interface ShellFrame {
  readonly url: string;
  readonly parent: unknown;
}

export interface ShellAsk {
  readonly sender: {
    readonly id: number;
    readonly isDestroyed?: () => boolean;
    readonly mainFrame?: unknown;
  };
  readonly senderFrame: ShellFrame | null;
}

// Whether a request comes from a registered top bar's main frame at the app's own origin.
export const mayAskShell = (topbars: ReadonlySet<number>, event: ShellAsk): boolean =>
  event.sender.isDestroyed?.() !== true &&
  topbars.has(event.sender.id) &&
  event.senderFrame !== null &&
  event.senderFrame.parent === null &&
  (event.sender.mainFrame === undefined || event.sender.mainFrame === event.senderFrame) &&
  destinationOf(event.senderFrame.url)._tag === "Local";

const ShellCommandSchema = Schema.Union([
  Schema.TaggedStruct("SwitcherToggle", {}),
  Schema.TaggedStruct("SwitcherClose", {}),
  // A search no longer than a name a person types.
  Schema.TaggedStruct("SwitcherType", { query: Schema.String.check(Schema.isMaxLength(200)) }),
  Schema.TaggedStruct("SwitcherMove", { by: Schema.Literals([1, -1]) }),
  Schema.TaggedStruct("SwitcherChoose", {}),
  Schema.TaggedStruct("PanelToggle", {}),
  Schema.TaggedStruct("Bubble", { height: Schema.Number }),
  Schema.TaggedStruct("Back", {}),
  Schema.TaggedStruct("Forward", {}),
  Schema.TaggedStruct("Reload", {}),
  Schema.TaggedStruct("ShowDownload", {}),
]);
export const decodeShellCommand = Schema.decodeUnknownOption(ShellCommandSchema);

export interface ShellBridgeOptions {
  // Absent while Native Chat is off: the view has no switcher and switcher commands are no-ops.
  readonly switcher?: EnvironmentSwitcher;
  // The 0248 frame around the Environment shown.
  readonly frame: Effect.Effect<ShellView["frame"]>;
  readonly panelState: () => ShellView["panel"];
  readonly togglePanel: () => void;
  // The height below a registered top bar where its status bubble may expand.
  readonly bubbleRoom?: (senderId: number) => number | undefined;
  readonly onBubble?: (senderId: number, height: number) => void;
  // Download sentence and page navigation actions for the active remote page.
  readonly download?: () => DownloadNote | undefined;
  // Native Chat only: the switcher's choice Chat is opening, or did not open.
  readonly chatOpen?: () => ShellView["chatOpen"];
  readonly onBack?: () => void;
  readonly onForward?: () => void;
  readonly onReload?: () => void;
  readonly onShowDownload?: () => void;
}

interface ShellBridge {
  // A top bar the unified window made, which may ask until its page ends.
  readonly registerTopbar: (contents: Electron.WebContents) => void;
  // The panel opened or closed: the bars learn the new state.
  readonly changed: () => void;
}

export const serve = Effect.fn("ShellBridge.serve")(function* (options: ShellBridgeOptions) {
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const topbars = new Set<number>();
  const switcherView = options.switcher === undefined ? Effect.undefined : options.switcher.view;
  const viewFor = (senderId: number) =>
    Effect.map(Effect.all([switcherView, options.frame]), ([switcher, frame]): ShellView => {
      const room = options.bubbleRoom?.(senderId);
      const download = options.download?.();
      const chatOpen = options.chatOpen?.();
      return {
        ...(switcher === undefined ? {} : { switcher }),
        panel: options.panelState(),
        frame,
        ...(room === undefined ? {} : { bubbleRoom: Math.max(0, Math.round(room)) }),
        ...(download === undefined ? {} : { download }),
        ...(chatOpen === undefined ? {} : { chatOpen }),
      };
    });
  const changed = () => {
    for (const id of topbars) {
      void run(viewFor(id)).then((state) => {
        const contents = Electron.webContents.fromId(id);
        if (contents !== undefined && !contents.isDestroyed()) {
          contents.send(SHELL_STATE_CHANGED_CHANNEL, state);
        }
      });
    }
  };
  const refuse = () => {
    throw new Error("refused: not the unified window's top bar");
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const stopListening = options.switcher?.onChange(changed) ?? (() => {});
      Electron.ipcMain.handle(SHELL_STATE_CHANNEL, (event) =>
        mayAskShell(topbars, event) ? run(viewFor(event.sender.id)) : refuse(),
      );
      Electron.ipcMain.handle(SHELL_COMMAND_CHANNEL, (event, argument: unknown) => {
        if (!mayAskShell(topbars, event)) return refuse();
        const command = decodeShellCommand(argument);
        if (Option.isNone(command)) throw new Error("refused: not a command of the top bar");
        switch (command.value._tag) {
          case "SwitcherToggle":
            return options.switcher === undefined
              ? undefined
              : run(Effect.asVoid(options.switcher.toggle));
          case "SwitcherClose":
            return options.switcher === undefined ? undefined : run(options.switcher.close);
          case "SwitcherType":
            return options.switcher === undefined
              ? undefined
              : run(options.switcher.type(command.value.query));
          case "SwitcherMove":
            return options.switcher === undefined
              ? undefined
              : run(options.switcher.move(command.value.by));
          case "SwitcherChoose":
            return options.switcher === undefined
              ? undefined
              : run(Effect.asVoid(options.switcher.choose));
          case "PanelToggle":
            options.togglePanel();
            return undefined;
          case "Bubble":
            options.onBubble?.(event.sender.id, command.value.height);
            return undefined;
          case "Back":
            options.onBack?.();
            return undefined;
          case "Forward":
            options.onForward?.();
            return undefined;
          case "Reload":
            options.onReload?.();
            return undefined;
          case "ShowDownload":
            options.onShowDownload?.();
            return undefined;
        }
      });
      return stopListening;
    }),
    (stopListening) =>
      Effect.sync(() => {
        stopListening();
        Electron.ipcMain.removeHandler(SHELL_STATE_CHANNEL);
        Electron.ipcMain.removeHandler(SHELL_COMMAND_CHANNEL);
      }),
  );
  const bridge: ShellBridge = {
    registerTopbar: (contents) => {
      const id = contents.id;
      topbars.add(id);
      contents.once("destroyed", () => topbars.delete(id));
    },
    changed,
  };
  return bridge;
});
