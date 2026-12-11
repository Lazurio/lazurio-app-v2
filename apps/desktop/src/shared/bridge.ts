import type { NetworksProblem } from "./networkBar.ts";

// The one contract between the app's local windows and its main process. Remote pages never see
// it: only the local windows get the preload that exposes it.

export const STATUS_CHANNEL = "lazurio:status";
// The main process sends the whole status again on this channel after every change.
export const STATUS_CHANGED_CHANNEL = "lazurio:status-changed";
// The person picks the update channel and installs a downloaded update (docs/adr/0005, point 4).
export const SET_UPDATE_CHANNEL_CHANNEL = "lazurio:set-update-channel";
export const INSTALL_UPDATE_CHANNEL = "lazurio:install-update";
// Agent Desktop (docs/adr/0006, point 5): its state, every change of it, and Stop.
export const DEVICE_STATE_CHANNEL = "lazurio:device-state";
export const DEVICE_STATE_CHANGED_CHANNEL = "lazurio:device-state-changed";
export const DEVICE_STOP_CHANNEL = "lazurio:device-stop";
// Agent Desktop's Environments and their switches (contract v3): a switch, adding the Environment
// the main window shows, removing one, and signing out of the app's Lazurio account.
export const DEVICE_SET_SWITCH_CHANNEL = "lazurio:device-set-switch";
export const DEVICE_ADD_ENVIRONMENT_CHANNEL = "lazurio:device-add-environment";
export const DEVICE_REMOVE_ENVIRONMENT_CHANNEL = "lazurio:device-remove-environment";
export const DEVICE_SIGN_OUT_CHANNEL = "lazurio:device-sign-out";
// macOS's permissions for Agent Desktop (docs/adr/0006, point 6): the pane of System Settings for
// one kind, macOS's question for Screen Recording, the answer to the guide, and the app's restart
// once Screen Recording was asked for.
export const DEVICE_OPEN_PERMISSION_SETTINGS_CHANNEL = "lazurio:device-open-permission-settings";
export const DEVICE_ASK_SCREEN_RECORDING_CHANNEL = "lazurio:device-ask-screen-recording";
export const DEVICE_CHECK_SCREEN_CAPTURE_CHANNEL = "lazurio:device-check-screen-capture";
export const DEVICE_ANSWER_PERMISSION_GUIDE_CHANNEL = "lazurio:device-answer-permission-guide";
export const DEVICE_RESTART_APP_CHANNEL = "lazurio:device-restart-app";
export const STATUS_PANEL_CHANNEL = "lazurio:status-panel";
// The main process asks the status column to bring its Updates section into view, after Check for
// updates in a menu.
export const SHOW_UPDATES_CHANNEL = "lazurio:show-updates";
export const COPY_STATUS_CHANNEL = "lazurio:copy-status";
// What a person without the Organization's network does, in a dialog of the system.
export const NETWORK_HELP_CHANNEL = "lazurio:network-help";
// Ends, for this run, the strip's label that says an update waits (UpdateNotInstalled).
export const DISMISS_UPDATE_WAITS_CHANNEL = "lazurio:dismiss-update-waits";
export const UPDATE_WAITS_SHOWN_CHANNEL = "lazurio:update-waits-shown";
// Copies the sign-in address of a tailnet that waits for sign-in; the address stays in the main
// process.
export const COPY_TAILNET_SIGN_IN_CHANNEL = "lazurio:copy-tailnet-sign-in";
// Opens again, in the system's browser, the sign-in of every tailnet that waits for one.
export const OPEN_TAILNET_SIGN_IN_CHANNEL = "lazurio:open-tailnet-sign-in";
// Loads the Environment's page again from the page that says why it did not show.
export const RETRY_PAGE_CHANNEL = "lazurio:retry-page";
// Leaves that page for the window's first page, the Overview (#68).
export const FIRST_PAGE_CHANNEL = "lazurio:first-page";
// Opens the Agent Desktop window (DevicePanel.ts), from the label that says an agent works.
export const DEVICE_OPEN_WINDOW_CHANNEL = "lazurio:device-open-window";
// The main window's tabs (#82): their state, every change of it, and what the strip asks for.
export const TABS_CHANNEL = "lazurio:tabs";
export const TABS_CHANGED_CHANNEL = "lazurio:tabs-changed";
export const TAB_COMMAND_CHANNEL = "lazurio:tab-command";
// The unified window's top bar (round 6), with Native Chat's flag only: the Environment switcher's
// and the right panel's state, its changes, and what the bar asks for (ShellBridge.ts).
export const SHELL_STATE_CHANNEL = "lazurio:shell-state";
export const SHELL_STATE_CHANGED_CHANNEL = "lazurio:shell-state-changed";
export const SHELL_COMMAND_CHANNEL = "lazurio:shell-command";
export const SIGN_IN_CHANNEL = "lazurio:sign-in";
// A sign-in for a browser elsewhere: the address only, no browser here opens (AuthClient).
export const SIGN_IN_ELSEWHERE_CHANNEL = "lazurio:sign-in-elsewhere";
// The return address the other browser ended on, brought here by the person.
export const FINISH_SIGN_IN_ELSEWHERE_CHANNEL = "lazurio:finish-sign-in-elsewhere";
export const SIGN_OUT_CHANNEL = "lazurio:sign-out";
// Closes the notice of another account than last time, until the next such sign-in.
export const DISMISS_OTHER_ACCOUNT_CHANNEL = "lazurio:dismiss-other-account";
// Copies the address of the account's sign-in under way, for a browser other than the system's.
export const COPY_SIGN_IN_CHANNEL = "lazurio:copy-sign-in";

export type HelperStatus =
  | { readonly name: string; readonly state: "ready"; readonly version: string }
  | { readonly name: string; readonly state: "failed"; readonly problem: string };

// The node of one tailnet. Approval of the Device follows the Organization's rules: a node that
// signed in but is not approved stays "running" without reaching any Environment.
export type TailnetStatus =
  | { readonly tailnet: string; readonly state: "starting" }
  | {
      readonly tailnet: string;
      readonly state: "needs-login";
      // Whether the app holds a sign-in address of the node to copy; never the address itself.
      readonly canCopySignIn: boolean;
    }
  | {
      readonly tailnet: string;
      readonly state: "running";
      readonly addresses: ReadonlyArray<string>;
    }
  | {
      readonly tailnet: string;
      readonly state: "stopped";
      readonly problem: string;
      // Why the node did not start, when the person can do something about it (ADR 0003).
      readonly reason?: TailnetStopReason;
      // The node's key file and state directory, which the window names in its advice.
      readonly files?: { readonly keyFile: string; readonly stateDirectory: string };
    };

type TailnetStopReason =
  | "no-keystore"
  | "key-inaccessible"
  | "key-not-saved"
  | "key-unreadable"
  | "state-unreadable";

// How the last navigation of the window's page ended, for Copy status: codes only, never an
// address. `code` is Chromium's network error, `responseCode` the page's HTTP status.
export type PageOutcome =
  | { readonly outcome: "none" }
  | { readonly outcome: "shown"; readonly responseCode: number }
  | { readonly outcome: "waiting"; readonly code: number }
  | { readonly outcome: "slow" }
  | { readonly outcome: "failed"; readonly code: number }
  | { readonly outcome: "proxy-refused" }
  | { readonly outcome: "refused"; readonly inBrowser: boolean }
  | { readonly outcome: "crashed"; readonly reason: string };

export type UpdateChannelName = "latest" | "nightly";

// Why the app does not update itself here: an unpackaged app, a Mac without Lazurio's Developer ID,
// or Linux outside an AppImage (docs/adr/0005, point 7).
export type UpdatesOffReason = "unpackaged" | "macos-unsigned" | "linux-not-appimage";

export type UpdateState =
  | { readonly phase: "off"; readonly reason: UpdatesOffReason }
  | { readonly phase: "idle" }
  | { readonly phase: "checking" }
  | { readonly phase: "downloading"; readonly version: string }
  | { readonly phase: "ready"; readonly version: string }
  | { readonly phase: "installing"; readonly version: string }
  // The installer started and the app quits for it.
  | { readonly phase: "restarting"; readonly version: string }
  | { readonly phase: "failed"; readonly problem: string }
  // The chosen channel has no release to update to yet (electron-updater's
  // ERR_UPDATER_LATEST_VERSION_NOT_FOUND or ERR_UPDATER_NO_PUBLISHED_VERSIONS): nothing failed.
  | { readonly phase: "no-release" };

// A ready update that a quit or the window's Restart could not install: a Mac asked for an
// administrator and nobody allowed it, or the install failed. A quit then leaves it alone until the
// person asks again or a newer version is ready.
export interface UpdateNotInstalled {
  readonly version: string;
  readonly reason: "administrator" | "failed";
}

export interface UpdatesStatus {
  readonly channel: UpdateChannelName;
  readonly state: UpdateState;
  readonly notInstalled?: UpdateNotInstalled;
  // Windows: a ready update installs at the next start, not at a quit (StartInstall.ts).
  readonly installsAtStart?: true;
}

// The channel of one Environment's agents to this computer, as the Device helper reports it.
export type DeviceChannelState =
  | { readonly state: "off" }
  | { readonly state: "connecting"; readonly failedAttempts: number }
  | { readonly state: "connected" }
  // The channel ended and opens again only after the person acts, with the helper's code for why
  // (the Environment refused the computer, or the utility Lazurio Agent Desktop is paired here).
  | { readonly state: "refused"; readonly reason: string }
  // The channel ended and spent its hand-over; it opens again with a new one, with the helper's code
  // for why.
  | { readonly state: "needs-hand-over"; readonly reason: string }
  // An agent works through it: the tool's name and the application, when the engine names one.
  | { readonly state: "working"; readonly tool: string; readonly application: string }
  // The connection to the helper was lost: nobody knows the channel's state any more.
  | { readonly state: "unknown" };

export interface DeviceEnvironmentStatus {
  readonly environmentId: string;
  readonly label: string;
  readonly channel: DeviceChannelState;
}

// Why a switch went off by itself. From Lazurio Auth: the sign-in did not finish, the session ended,
// or the hand-over was refused (404 an unknown Environment, 403 another person's, 409 an Environment
// that cannot take a computer now, "rejected" anything else final). From the Device helper: its
// Refused code. From the app: the Device helper could not take the channel.
export type DeviceSwitchProblem =
  | {
      readonly from: "auth";
      readonly reason:
        | "sign-in-failed"
        | "signed-out"
        | "unknown-environment"
        | "not-permitted"
        | "not-member"
        | "environment-state-conflict"
        | "rejected";
    }
  | { readonly from: "helper"; readonly reason: string; readonly httpStatus: number }
  // From the app: the Device helper could not take the channel, or did not confirm a channel's stop,
  // so the app ended the helper and confirmed that every engine ended.
  | { readonly from: "app"; readonly reason: "helper-unavailable" | "stop-not-confirmed" };

// Where an Environment's switch is. It is on in every phase but "off".
export type DeviceSwitchPhase =
  | {
      readonly phase: "off";
      readonly problem: DeviceSwitchProblem | null;
      // When the switch went off with its problem (milliseconds since the epoch, the app's clock):
      // the problem is the outcome of that attempt, and the window says from when.
      readonly at?: number;
    }
  // The app waits for the person to sign in in the system's browser.
  | { readonly phase: "signing-in" }
  // The app asks Lazurio Auth for a hand-over.
  | { readonly phase: "connecting" }
  // The Device helper has the channel; its state tells the rest.
  | { readonly phase: "channel" }
  // The app tries again: Lazurio Auth did not answer, or the channel ended and needs a new
  // hand-over.
  | { readonly phase: "retrying"; readonly cause: "auth-unavailable" | "needs-hand-over" }
  // The app asked the helper to close the channel and waits for its confirmation.
  | { readonly phase: "stopping" }
  // The helper did not confirm the stop, and its end could not be confirmed either: nobody knows
  // whether the channel is closed.
  | { readonly phase: "unknown" };

export interface DeviceSwitchStatus {
  // `https://<host>` of the Environment's Lazurio.
  readonly origin: string;
  readonly host: string;
  // The names the Environment's Lazurio gave (shell.json), when the app read them; the window
  // falls back to the name from the address (environmentName.ts).
  readonly name?: string;
  readonly organization?: string;
  readonly switch: DeviceSwitchPhase;
  readonly channel: DeviceChannelState;
  // The person left the switch on: their consent lasts until they turn it off, and the app turns
  // the switch on again at its next start, also while it is off now with a problem.
  readonly consent?: true;
}

// The two permissions of macOS that Agent Desktop's engine needs (docs/adr/0006, point 6).
export type DevicePermissionKind = "accessibility" | "screen";

// Whether Screen Recording was asked for: never, in this run of the app, or in an earlier run.
// macOS shows its own question at the first request of an app only, so "now" means it may be on
// the screen, and "before" that it will not come again.
type ScreenRecordingAsked = "never" | "now" | "before";

// The guide through both permissions (docs/adr/0006, point 6): "offer" asks at the first start on
// a Mac whether to set them up, "steps" leads through the missing ones, and "done" shows both
// allowed once the guide ran.
type PermissionGuide = "offer" | "steps" | "done";

// The guide's last step: a capture of the app's own, so macOS asks about direct screen access
// (its private window picker question) before an agent's first screenshot would wait for it.
type ScreenCaptureCheck = "unchecked" | "checking" | "failed" | "allowed";

// Whether each is allowed now, as macOS says without asking. macOS applies a newly allowed Screen
// Recording only to a new process, so "not allowed" may mean "allowed, waits for a restart".
export interface DevicePermissions {
  readonly accessibility: boolean;
  readonly screen: boolean;
  readonly screenAsked: ScreenRecordingAsked;
  readonly capture: ScreenCaptureCheck;
  readonly guide: PermissionGuide;
}

// The person's answer to the guide: set the permissions up now, later, or close the guide once
// both are allowed.
export type PermissionGuideAnswer = "start" | "later" | "done";

// Agent Desktop on this computer (docs/adr/0006). "absent": this build runs no Device helper;
// "failed": the helper did not start or refused its configuration; "lost": the app lost its
// connection to the helper without stopping it, and cannot reach it any more.
export interface DeviceStatus {
  readonly state: "absent" | "starting" | "ready" | "failed" | "lost";
  readonly environments: ReadonlyArray<DeviceEnvironmentStatus>;
  // The Environment whose agent works on the computer now, if one does; "unknown" once the
  // connection was lost and nothing confirmed that every agent's work ended.
  readonly agent: { readonly environmentId: string; readonly label: string } | null | "unknown";
  // The app's own Lazurio account (its sign-in with Lazurio Auth).
  readonly account: "signed-in" | "signed-out";
  // The account's name from the sign-in's ID token, when it carried one.
  readonly accountName?: string;
  // The Environments the person added, each with its switch, off after every start.
  readonly switches: ReadonlyArray<DeviceSwitchStatus>;
  // The origin of the Environment the main window shows, when it is not in the list yet.
  readonly addable: string | null;
  // The account's sign-in under way has handed its address to the browser, so the main process
  // can copy it for another browser or profile; the address never comes here.
  readonly signInCopyable?: true;
  // Only on a Mac: the guide at the first start, after a click on a switch in this run found a
  // permission missing (the switch stayed off), or from a guide started earlier, until both are
  // allowed and, for the guide, closed.
  readonly permissions?: DevicePermissions;
}

export interface AppStatus {
  readonly appVersion: string;
  readonly generation: "GEN4";
  readonly helpers: ReadonlyArray<HelperStatus>;
  readonly tailnets: ReadonlyArray<TailnetStatus>;
  // No network of the Organization, and none joined in its place: a stable build with neither IT's
  // policy, the person's setting nor a list from their account, or an account whose list is empty.
  readonly networkMissing: boolean;
  // The networks wait for the account's sign-in: a packaged app signed out starts none of them,
  // whatever their source (SignedOutNetworks).
  readonly networksWaitForSignIn?: boolean;
  // After a sign-in of another account than the last one on this computer: its name, empty when
  // unknown (AuthClient.otherAccount); absent otherwise.
  readonly otherAccount?: string;
  // The last sign-out ended the session here, but Lazurio Auth did not revoke its token and the
  // app could not keep it (AuthClient.signOutUnrevoked): "retrying" while this run still tries,
  // "expires" once nothing will and the session at Auth ends on its own.
  readonly signOutUnrevoked?: "retrying" | "expires";
  // Where the tailnets come from: the computer's IT policy, the person's own setting, the person's
  // directory at Lazurio Auth (after a sign-in), the list built into the app, or development's.
  readonly tailnetSource: "policy" | "user-setting" | "lazurio-auth" | "built-in" | "development";
  // Whether the app is signed in to Lazurio with its own client; needs-sign-in: signed in from
  // before the app asked for the person's networks, so a new sign-in grants them.
  readonly account: "signed-in" | "signed-out" | "needs-sign-in";
  // Why the latest read of the person's networks was not taken; the last complete list stays.
  readonly networksProblem: NetworksProblem | null;
  // The networks of the latest read that Lazurio Auth answered without their zones and the app
  // routes by their control server's suffix (Auth's docs/network-directory-read.md).
  readonly networksByControlServer: ReadonlyArray<string>;
  // The networks of the latest read the app left out: no zones and a control server of another
  // form, or a personal network without its own suffixes. The others are used.
  readonly networksSkipped: ReadonlyArray<string>;
  // True while a sign-in with the Lazurio account is already under way in any local view.
  readonly signingIn?: boolean;
  // The account's sign-in under way has handed its address to the browser, so it can be copied.
  readonly signInCopyable: boolean;
  readonly updates: UpdatesStatus;
  // The update that could not install, said once in the strip's label at the start after it, until
  // its "?" opened the app's status.
  readonly updateWaits: UpdateNotInstalled | null;
  readonly page: PageOutcome;
  // True while the status panel takes the whole window width (below 640 px) instead of sitting
  // beside the page as a side column.
  readonly statusFullWidth?: boolean;
}

// The main window's top bar state, as the main process gives it: single-page navigation,
// microphone-refused notice, download sentence, and bubble clearance.
export interface TabsView {
  readonly hasPage: boolean;
  readonly loading: boolean;
  // The page asked for the microphone, which the app refused (main/PagePermissions.ts).
  readonly microphone?: true;
  // Where the page can go in its history.
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  // A download a page started, said in one sentence in the strip (main/Downloads.ts).
  readonly download?: DownloadNote;
  // The height under the strip, where its bubble may lie over the page.
  readonly bubbleRoom?: number;
}

// A download as the strip says it: its file's name and the name of the folder it goes to, never a
// path. A cancelled download says nothing: the person chose it.
export interface DownloadNote {
  readonly phase: "saving" | "saved" | "failed";
  readonly name: string;
  readonly folder: string;
}

// Legacy tab-strip command shape kept for LazurioBridge.tabs until Kolo 7.4 removes TABS_* from preload.
type TabCommand =
  | { readonly _tag: "Back" }
  | { readonly _tag: "Forward" }
  // Shows the file of the download the strip speaks of in the system's file manager.
  | { readonly _tag: "ShowDownload" }
  // The bubble "Status" under the strip: the height it takes over the page, 0 once it closed.
  | { readonly _tag: "Bubble"; readonly height: number }
  | { readonly _tag: "Reload" };

// The Environment switcher as the top bar draws it (EnvironmentSwitcher.ts): names, kinds and the
// cursor only, never an Environment's id, address or token. The bar chooses by the cursor.
interface ShellSwitcherRow {
  readonly name: string;
  readonly organization?: string;
  readonly kind: "personal" | "work" | "team" | "services" | "automated";
  readonly current: boolean;
}

type ShellSectionTitle =
  | { readonly _tag: "Recent" }
  | { readonly _tag: "Home" }
  | { readonly _tag: "Organization"; readonly name: string | null };

export interface ShellView {
  // Absent while Native Chat is off: there is no switcher, so the bar draws none.
  readonly switcher?: {
    readonly open: boolean;
    readonly query: string;
    readonly cursor: number;
    readonly sections: ReadonlyArray<{
      readonly title: ShellSectionTitle;
      readonly rows: ReadonlyArray<ShellSwitcherRow>;
    }>;
    readonly current: { readonly name: string; readonly organization?: string } | null;
  };
  readonly panel: {
    readonly open: boolean;
    readonly loading?: boolean;
    readonly canGoBack?: boolean;
    readonly canGoForward?: boolean;
    // The current remote page asked for the microphone, which the app refused.
    readonly microphone?: true;
    // The bar may open and close the right panel: only with Native Chat, whose panel it is.
    readonly toggles?: true;
  };
  // The 0248 frame around the Environment shown (EnvironmentFrame.ts), none around one's own.
  readonly frame: { readonly tone: "blue" | "red"; readonly environment: string } | null;
  // The height under the top bar, where its status bubble may lie over the page.
  readonly bubbleRoom?: number;
  // The sentence about the last download a page started, for a few seconds after it ends.
  readonly download?: DownloadNote;
}

// What the top bar asks for; the main process decodes it (ShellCommandSchema in ShellBridge.ts).
type ShellCommand =
  | { readonly _tag: "SwitcherToggle" }
  | { readonly _tag: "SwitcherClose" }
  | { readonly _tag: "SwitcherType"; readonly query: string }
  | { readonly _tag: "SwitcherMove"; readonly by: 1 | -1 }
  | { readonly _tag: "SwitcherChoose" }
  | { readonly _tag: "PanelToggle" }
  | { readonly _tag: "Bubble"; readonly height: number }
  | { readonly _tag: "Back" }
  | { readonly _tag: "Forward" }
  | { readonly _tag: "Reload" }
  | { readonly _tag: "ShowDownload" };

export interface LazurioBridge {
  readonly status: () => Promise<AppStatus>;
  // Calls the listener with the whole status after every change; the result stops it.
  readonly onStatus: (listener: (status: AppStatus) => void) => () => void;
  readonly onShowUpdates: (listener: () => void) => () => void;
  readonly setUpdateChannel: (channel: UpdateChannelName) => Promise<void>;
  // Installs a downloaded update: the app restarts once no agent works on the computer.
  readonly installUpdate: () => Promise<void>;
  // Shows or hides the app's status column beside the page.
  readonly setStatusPanel: (shown: boolean) => Promise<void>;
  // Copies the app's status as text without secrets (statusText.ts) to the clipboard.
  readonly copyStatus: () => Promise<void>;
  // Says in a dialog of the system why the Organization's network is missing and what to do.
  readonly showNetworkHelp: () => Promise<void>;
  readonly dismissUpdateWaits: () => Promise<void>;
  // The strip showed the update that did not install, in its label or its bubble, while the
  // window could be seen: later starts keep quiet about it. False when the main window was hidden
  // or minimized, so the strip says it again once it shows.
  readonly updateWaitsShown: () => Promise<boolean>;
  // Copies the sign-in address of a tailnet that waits for sign-in to the clipboard; fails when
  // the app holds none.
  readonly copyTailnetSignIn: (tailnet: string) => Promise<void>;
  // Opens again the sign-in of every tailnet that waits for one, in the system's browser.
  readonly openTailnetSignIn: (tailnet: string) => Promise<void>;
  // Loads the Environment's page again; settles once the attempt has shown or failed.
  readonly retryPage: () => Promise<void>;
  // Loads the window's first page, the Overview, instead; settles like retryPage.
  readonly firstPage: () => Promise<void>;
  // Signs in to Lazurio in the system's browser; the app then joins the person's networks.
  readonly signIn: () => Promise<void>;
  // Starts the sign-in for a browser elsewhere; copySignIn then copies its address.
  readonly signInElsewhere: () => Promise<void>;
  // Finishes that sign-in with the address the other browser ended on (127.0.0.1 of this computer).
  readonly finishSignInElsewhere: (address: string) => Promise<void>;
  // Copies the address of the sign-in under way; refused while none waits.
  readonly copySignIn: () => Promise<void>;
  // Closes the notice of another account than last time; it stays closed after a restart.
  readonly dismissOtherAccount: () => Promise<void>;
  // Signs out of the app's Lazurio account, with or without Agent Desktop.
  readonly signOut: () => Promise<void>;
  // Agent Desktop. Only the app's local windows have it, never a remote page.
  readonly device: DeviceBridge;
  readonly tabs: TabsBridge;
  // The unified window's top bar; its main process answers only with Native Chat's flag.
  readonly shell: ShellBridge;
}

interface ShellBridge {
  readonly getState: () => Promise<ShellView>;
  // Calls the listener with the whole state after every change; the result stops it.
  readonly subscribe: (listener: (view: ShellView) => void) => () => void;
  readonly command: (command: ShellCommand) => Promise<void>;
}

interface TabsBridge {
  readonly getState: () => Promise<TabsView>;
  // Calls the listener with the whole state after every change; the result stops it.
  readonly subscribe: (listener: (view: TabsView) => void) => () => void;
  readonly command: (command: TabCommand) => Promise<void>;
}

interface DeviceBridge {
  readonly getState: () => Promise<DeviceStatus>;
  // Calls the listener with the whole state after every change; the result stops it.
  readonly subscribe: (listener: (status: DeviceStatus) => void) => () => void;
  // Stop: ends the work of the agent that holds the computer now.
  readonly stop: () => Promise<void>;
  // Only a click in this native window turns a switch on (docs/adr/0006, point 5).
  readonly setSwitch: (origin: string, on: boolean) => Promise<void>;
  // Adds the Environment the main window shows; `origin` is the one this window offered.
  readonly addEnvironment: (origin: string) => Promise<void>;
  readonly removeEnvironment: (origin: string) => Promise<void>;
  // Signs out of the app's Lazurio account and turns every switch off.
  readonly signOut: () => Promise<void>;
  // Opens the Agent Desktop window, or brings it to the front.
  readonly openWindow: () => Promise<void>;
  // macOS only: lists the app for that permission and opens its pane of System Settings.
  readonly openPermissionSettings: (kind: DevicePermissionKind) => Promise<void>;
  // macOS only: asks macOS for Screen Recording, which shows its own question the first time.
  readonly askScreenRecording: () => Promise<void>;
  // macOS only, with both allowed in the guide: one small capture, which macOS may ask about.
  readonly checkScreenCapture: () => Promise<void>;
  // macOS only: the person's answer to the guide.
  readonly answerPermissionGuide: (answer: PermissionGuideAnswer) => Promise<void>;
  // macOS only, once Screen Recording was asked for and is still missing: starts the app again.
  readonly restartApp: () => Promise<void>;
}
