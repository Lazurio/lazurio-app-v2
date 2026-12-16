import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { APP_NAME } from "../shared/appName.ts";
import type { TrayText } from "../ui/messages.ts";

// The app's life outside its window, without Electron so tests can call it: closing the window
// hides it, every quit goes through the program's own end, the start at the sign-in to Windows is
// hidden, and the first hidden window says once where the app went.

// Closing the main window hides it; it closes only while the app quits.
// While an agent holds the computer the window stays: hiding it would hide that an agent works and
// its Stop (docs/adr/0006).
export const closeStep = (quitting: boolean, agentWorks = false): "hide" | "close" | "keep" =>
  quitting ? "close" : agentWorks ? "keep" : "hide";

// Windows and Linux keep the app in the notification area; a Mac keeps it in the Dock.
export const keepsRunningInTray = (platform: string): boolean => platform !== "darwin";

// While the program runs, a before-quit never quits by itself: the program installs a ready
// update or joins an install (Updates.quitDecision), stops the helpers, and only then quits.
export const beforeQuitStep = (
  decision: "install" | "wait" | "quit",
): "install" | "wait" | "end-program" => (decision === "quit" ? "end-program" : decision);

// Race only the quit signal against the window. Closing a still-loading window can reject
// its load, and must never interrupt the captured wait for work or the handoff.
export const runUntilQuit = <E, R>(
  opening: Effect.Effect<unknown, E, R>,
  quit: Deferred.Deferred<Effect.Effect<void>>,
  prepared: boolean,
) => {
  const running = Effect.andThen(opening, Effect.never);
  const signal = Deferred.await(quit);
  // Register before opening can synchronously trigger a prepared quit. Other callers
  // keep their original window-first order.
  return Effect.flatten(
    prepared ? Effect.raceFirst(signal, running) : Effect.raceFirst(running, signal),
  );
};

// A quit (a second start with --quit, Cmd+Q) before the program's own before-quit is registered,
// or after it was released while the app ends, would end Electron without stopping the helpers. It
// is held, and asked again once the program's own quit is ready.
export const startQuitStep = (ready: boolean): "hold" | "pass" => (ready ? "pass" : "hold");

const HIDDEN_ARGUMENT = "--hidden";

export const startsHidden = (argv: ReadonlyArray<string>): boolean =>
  argv.includes(HIDDEN_ARGUMENT);

// `Lazurio App.exe --quit` while the app runs: the running app quits as with the tray's Quit
// (through before-quit, so a ready update installs). A closed window only hides it, so this is
// how a script, the Windows update trial among them, ends it without killing it.
const QUIT_ARGUMENT = "--quit";

// `--show-status` opens the window with the app's status column (task of 2026-11-18: the column
// is hidden by default), at a first start or as a second start over the running app, so a script
// over SSH or a support call can open it without a click.
const SHOW_STATUS_ARGUMENT = "--show-status";

export const showsStatus = (argv: ReadonlyArray<string>): boolean =>
  argv.includes(SHOW_STATUS_ARGUMENT);

// `--show-agent-desktop`: the Agent Desktop window opens, at the start or from a second start, so a
// coordinator can open it over SSH without a click.
const AGENT_DESKTOP_ARGUMENT = "--show-agent-desktop";
// `--show-native-chat`: opens the isolated Native Chat window when LAZURIO_APP_NATIVE_CHAT is on.
const NATIVE_CHAT_ARGUMENT = "--show-native-chat";

export const secondStart = (
  argv: ReadonlyArray<string>,
  nativeChatEnabled = false,
): "quit" | "show-status" | "agent-desktop" | "native-chat" | "show" =>
  argv.includes(QUIT_ARGUMENT)
    ? "quit"
    : showsStatus(argv)
      ? "show-status"
      : argv.includes(AGENT_DESKTOP_ARGUMENT)
        ? "agent-desktop"
        : nativeChatEnabled && argv.includes(NATIVE_CHAT_ARGUMENT)
          ? "native-chat"
          : "show";

// The app's AppUserModelID on Windows: electron-builder gives the Start menu shortcut the
// `appId` of electron-builder.yml, and a toast shows only when the app names the same one. The
// sign-in's `Run` value carries it as its name, so the uninstaller removes exactly that value
// (build/installer.nsh).
export const APP_USER_MODEL_ID = "io.lazurio.app";

interface LoginItem {
  readonly openAtLogin: true;
  readonly args: ReadonlyArray<string>;
  readonly name: string;
}

// A packaged app on Windows starts at the person's sign-in, hidden, and turns on again the switches
// the person left on (docs/adr/0006: consent until revoked); a Mac starts through MacLoginItem.ts.
// Development and tests write nothing to the registry.
export const loginItem = (options: {
  readonly platform: string;
  readonly packaged: boolean;
}): Option.Option<LoginItem> =>
  options.platform === "win32" && options.packaged
    ? Option.some({ openAtLogin: true, args: [HIDDEN_ARGUMENT], name: APP_USER_MODEL_ID })
    : Option.none();

interface TrayActions {
  readonly show: () => void;
  readonly showStatus: () => void;
  // As the window's menu: looks for an update, or installs the ready one (AppMenu.ts).
  readonly checkUpdates: () => void;
  readonly agentDesktop: () => void;
  readonly stopAgent: () => void;
  readonly quit: () => void;
}

// Stop only while an agent holds the computer (agentBar.workingAgent).
export const trayMenu = (
  text: TrayText,
  actions: TrayActions,
  agentWorking: boolean,
  readyVersion: string | null = null,
): ReadonlyArray<{ readonly label: string; readonly click: () => void }> => [
  { label: text.open, click: actions.show },
  { label: text.status, click: actions.showStatus },
  {
    label:
      readyVersion === null
        ? text.checkUpdates
        : text.restartToUpdate.replace("{version}", readyVersion),
    click: actions.checkUpdates,
  },
  { label: text.agentDesktop, click: actions.agentDesktop },
  ...(agentWorking ? [{ label: text.stopAgent, click: actions.stopAgent }] : []),
  { label: text.quit, click: actions.quit },
];

export const trayTooltip = (text: TrayText, agentWorking: boolean): string =>
  agentWorking ? text.workingTooltip : APP_NAME;

// `<userData>/tray.json`: whether the notice of the first hidden window was shown.
const NoticeFile = Schema.Struct({ hiddenNoticeShown: Schema.Boolean });
const decodeNotice = Schema.decodeUnknownOption(Schema.fromJsonString(NoticeFile));
const encodeNotice = Schema.encodeOption(Schema.fromJsonString(NoticeFile));

// Shows the notice the first time it is asked to, ever: afterwards the file says so. When the file
// cannot be saved, the notice still shows only once in this run.
export const noticeOnce = Effect.fn("Lifecycle.noticeOnce")(function* (
  path: string,
  show: Effect.Effect<void>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  let shown = Option.match(
    Option.flatMap(yield* fileSystem.readFileString(path).pipe(Effect.option), decodeNotice),
    { onNone: () => false, onSome: (file) => file.hiddenNoticeShown },
  );
  const save = Effect.gen(function* () {
    const text = encodeNotice({ hiddenNoticeShown: true });
    if (Option.isNone(text)) return;
    const temporary = `${path}.new`;
    yield* fileSystem.makeDirectory(paths.dirname(path), { recursive: true });
    yield* fileSystem.writeFileString(temporary, `${text.value}\n`);
    yield* fileSystem.rename(temporary, path);
  }).pipe(
    Effect.catch(() => Effect.logWarning("the tray's notice could not be saved; it shows again")),
  );
  return Effect.suspend(() => {
    if (shown) return Effect.void;
    shown = true;
    // Saved first, then said: whoever hears the notice finds it remembered (review of #57).
    return save.pipe(Effect.andThen(show));
  });
});
