// Every text a person sees in the app's local windows, in Czech and English. Components never
// carry text of their own.

import type { NetworksProblemCode } from "../shared/networkBar.ts";
import { APP_NAME } from "../shared/appName.ts";
import type { FailureReason, PageKind } from "../shared/pageProblem.ts";
import type { TabApp } from "../shared/tabTitle.ts";

// What to do about a node that did not start (ADR 0003): the lead before the files it names, and
// what follows.
interface Advice {
  readonly lead: string;
  readonly after?: string;
}

export interface Text {
  readonly generation: string;
  readonly version: string;
  readonly helpers: string;
  readonly ready: string;
  readonly failed: string;
  readonly tailnets: string;
  readonly noTailnets: string;
  // A stable build without the Organization's network.
  readonly networkMissing: string;
  // The network setting appeared while the app ran: it starts again (SettingWatch.ts, #81).
  readonly networkFound: string;
  // The person's networks from their account changed: it starts again (NetworkDirectory.ts).
  readonly networksChanged: string;
  // The sentences for each step of the account's sign-in (shared/networkBar.ts), for the page in
  // an Environment's place and "What to do" under the strip label's "?".
  readonly networkBarSteps: {
    readonly reading: string;
    readonly notRead: string;
    // Why, after notRead (shared/networkBar.ts NetworksProblemCode); {names} names the networks.
    readonly notReadBecause: Readonly<Record<NetworksProblemCode, string>>;
    // Networks without addresses the app left out; the others are used. {names} names them.
    readonly skippedOne: string;
    readonly skippedMany: string;
    readonly empty: string;
    readonly signingIn: string;
    readonly tryAgain: string;
    // The app joins the built-in Lazurio Example only: the sign-in brings the person's own.
    readonly ownNetworks: string;
    // The sign-in button's words in a narrow window.
    readonly signInShort: string;
    // Another account than the last one signed in (AuthClient.otherAccount), and what to do.
    readonly otherAccount: string;
    // A sign-out the Lazurio account has not ended yet (AppStatus.signOutUnrevoked): the label,
    // and the sentence while the app still tries again or once the sign-in expires on its own.
    readonly signOutUnfinished: string;
    // Below 560 px one button names the reason and opens the bubble with the sentence and action.
    readonly signOutUnfinishedActionNarrow: string;
    readonly signOutUnfinishedRetrying: string;
    readonly signOutUnfinishedExpires: string;
    readonly otherAccountAction: string;
    // The action in the strip, short so that the label fits at 600 px.
    readonly otherAccountActionShort: string;
    // Below 560 px the button that names the reason and opens the bubble (signOutUnfinished too).
    readonly otherAccountActionNarrow: string;
    // Closes the notice until the next sign-in of another account.
    readonly otherAccountDismiss: string;
    readonly otherAccountHelp: string;
    readonly copy: string;
    readonly copyShort: string;
    readonly copied: string;
    readonly copyFailed: string;
    readonly copyFailedShort: string;
  };
  // The heading of the nodes' addresses under the technical details.
  readonly addresses: string;
  // The whole explanation ("What to do") for a read that failed, and for left-out networks.
  readonly networkNotReadHelp: string;
  readonly networkSkippedHelp: string;
  // What to do when the account's list names no network yet: the Overview first, then Try again.
  readonly networkEmptyHelp: string;
  // Networks routed by their control server's suffix, under the networks; {names} names them.
  readonly networksByControlServer: string;
  // Signing in for the person's networks, while the app has none from their account yet.
  readonly networksSignIn: string;
  // The status column's sign-in for a browser elsewhere, which opens no browser here.
  readonly networksSignInElsewhere: string;
  // How to finish it, its field for the return address, and its button.
  readonly networksSignInElsewhereSteps: string;
  readonly networksSignInElsewhereField: string;
  readonly networksSignInElsewhereFinish: string;
  readonly networksSignInElsewhereWrong: string;
  readonly networksSignInHint: string;
  readonly networksSignInFailed: string;
  // The app's account while Agent Desktop does not show it.
  readonly accountSignedIn: string;
  readonly accountSignOut: string;
  readonly starting: string;
  readonly "needs-login": string;
  readonly running: string;
  readonly stopped: string;
  readonly noKeystore: string;
  readonly keyInaccessible: Advice;
  readonly keyNotSaved: Advice;
  readonly keyUnreadable: Advice;
  readonly stateUnreadable: Advice;
  readonly updates: UpdatesText;
  readonly device: DeviceText;
  readonly nativeChat: NativeChatText;
  // The remote page's place while a tailnet's page cannot be reached yet (Waiting.tsx).
  readonly waiting: {
    readonly title: string;
    readonly lead: string;
    readonly showStatus: string;
    // The step the page waits for, from the tailnets' state (shared/waitingStep.ts).
    readonly signInTitle: string;
    readonly signInLead: string;
    readonly signInAgain: string;
    readonly connectingTitle: string;
    readonly connectingLead: string;
    // The network runs and the Environment does not answer: not approved yet, or not running. The
    // app cannot tell the two apart, so the sentence fits both.
    readonly unreachableTitle: string;
    readonly unreachableLead: string;
    readonly keyTitle: string;
    readonly keyUnopenedLead: string;
    readonly keyLead: string;
  };
  // The remote page's place when its load failed, with the reason and Retry (Waiting.tsx).
  readonly page: PageText;
  readonly tray: TrayText;
  // The app's status column, hidden by default, and its actions.
  readonly status: StatusText;
  readonly menu: MenuText;
  // The strip of the main window's tabs (Tabs.tsx).
  readonly tabs: TabsText;
  // The unified window's 0248 frame (EnvironmentFrame.ts): what its label says before the name.
  readonly frame: { readonly shared: string; readonly serviced: string };
  // The system could not open an address in the browser.
  readonly browser: { readonly failed: string; readonly copy: string; readonly close: string };
  // The menu of a right-click on a page (ContextMenu.ts).
  readonly contextMenu: {
    readonly cut: string;
    readonly copy: string;
    readonly paste: string;
    readonly selectAll: string;
    readonly copyLink: string;
    readonly openInBrowser: string;
  };
}

// {host} is the page's host, {code} Chromium's network error.
interface PageText {
  readonly retry: string;
  readonly retrying: string;
  // To the window's first page, the Overview (#68).
  readonly back: string;
  readonly failedTitles: Readonly<Record<PageKind, string>>;
  readonly slowTitles: Readonly<Record<PageKind, string>>;
  readonly slowLead: string;
  readonly reasons: Readonly<Record<FailureReason, string>>;
  readonly code: string;
  readonly proxyLead: string;
  readonly refusedTitle: string;
  readonly refusedLead: string;
  readonly browserTitle: string;
  readonly browserLead: string;
  // An in-window sign-in tried to leave for an external provider such as Google or Apple.
  readonly signInProviderTitle: string;
  readonly signInProviderLead: string;
  readonly signInProviderBack: string;
  // GitHub redirected an in-window sign-in to another foreign HTTP(S) host.
  readonly signInExternalTitle: string;
  readonly signInExternalLead: string;
  readonly signInExternalNoBackLead: string;
  // An in-window sign-in reached GitHub's login form; explain why before uncovering it.
  readonly signInRequiredTitle: string;
  readonly signInRequiredLead: string;
  readonly signInRequiredContinue: string;
  // An Environment's oauth2-proxy callback returned HTTP 403.
  readonly signInCallbackRefusedTitle: string;
  readonly signInCallbackRefusedLead: string;
  readonly crashedTitles: Readonly<Record<PageKind, string>>;
  // A load failed while the Organization's network is not set up (#81).
  readonly networkTitle: string;
  readonly networkLead: string;
  readonly crashedLead: string;
  readonly persists: string;
}

interface StatusText {
  readonly title: string;
  readonly hide: string;
  readonly close: string;
  // Why Hide does not work while an agent holds the computer.
  readonly copy: string;
  readonly copied: string;
  readonly copyFailed: string;
  // The section with the helper programs and their versions, folded.
  readonly details: string;
}

// The window's menu (AppMenu.ts).
// {module} is a module's name in its address. A tab's place (its Environment or Organization)
// follows its app's name.
export interface TabsText {
  readonly strip: string;
  readonly back: string;
  readonly forward: string;
  readonly reload: string;
  readonly newTab: string;
  // {title} is the tab's whole name.
  readonly close: string;
  readonly apps: Readonly<Record<Exclude<TabApp, "module">, string>>;
  // A download a page started (main/Downloads.ts): {name} is the file's name, {folder} the name
  // of the folder the person chose. The folder comes first, so a long name never hides it.
  readonly download: {
    readonly saving: string;
    readonly saved: string;
    readonly failed: string;
    // The saved file's sentence is a button that shows the file in its folder.
    readonly show: string;
  };
  // The strip without a page (no tab): its place says so, and the label stays.
  readonly noPage: string;
  // A tab whose page asked for the microphone, which the app refused: its icon, and the bubble's
  // title and sentence after a click on it.
  readonly microphone: {
    readonly icon: string;
    readonly title: string;
    readonly text: string;
  };
  // The label at the end of the strip (variant B of the window's messages): one state, one action
  // and "?" for the whole explanation.
  readonly label: {
    readonly help: string;
    readonly agent: string;
    readonly stop: string;
    // Stop in a narrow window, where the label's state does not show.
    readonly stopAgent: string;
    // A stop that failed, short enough for a narrow window beside Stop, which tries again.
    readonly stopFailed: string;
    readonly notSignedIn: string;
    readonly signingIn: string;
    readonly signInFailed: string;
    readonly reading: string;
    readonly notRead: string;
    readonly skipped: string;
    readonly empty: string;
    readonly notSetUp: string;
    // {version} is the update's version.
    readonly version: string;
    readonly install: string;
  };
  // The bubble "Status" under the label's "?": every message with its sentence and action.
  readonly bubble: {
    readonly title: string;
    readonly close: string;
    readonly ok: string;
    readonly appStatus: string;
    readonly agentTitle: string;
    // {label} is the Environment's name.
    readonly agentText: string;
    readonly networkTitle: string;
    readonly networkSignIn: string;
    readonly whatToDo: string;
    readonly updateTitle: string;
    // {version} is the update's version.
    readonly updateAdministrator: string;
    readonly updateFailed: string;
    // A ready update: it installs when the app quits (a Mac), or at its next start (Windows).
    readonly updateReady: string;
    readonly updateReadyAtStart: string;
  };
}

export interface NativeChatText {
  readonly title: string;
  readonly subtitle: string;
  readonly refresh: string;
  readonly unavailableTitle: string;
  readonly unavailableLead: string;
  readonly availableHeading: string;
  readonly connectedHeading: string;
  readonly noEnvironmentsTitle: string;
  readonly noEnvironmentsLead: string;
  readonly connectButton: string;
  readonly reconnectButton: string;
  readonly connectingButton: string;
  readonly disconnectButton: string;
  readonly removeButton: string;
  readonly threadsLabel: string;
  readonly threadsEmpty: string;
  readonly threadsLoadFailed: string;
  readonly threadsSnapshotTruncated: string;
  readonly loadOlderThreadsButton: string;
  // {count} is formatted with Intl.NumberFormat.
  readonly loadOlderThreadsWithCount: string;
  readonly olderThreadsLoadFailed: string;
  readonly searchThreadsLabel: string;
  readonly searchThreadsPlaceholder: string;
  readonly searchThreadsButton: string;
  readonly clearSearchButton: string;
  readonly searchThreadsTooShort: string;
  readonly searchThreadsEmpty: string;
  readonly searchThreadsFailed: string;
  readonly untitledThread: string;
  // {thread} is the human title of the currently selected thread.
  readonly messageLabelSelected: string;
  readonly messageLabelNoThread: string;
  readonly messagePlaceholder: string;
  readonly sendButton: string;
  // {count} is formatted with Intl.NumberFormat; selected by Intl.PluralRules.
  readonly threadCountOne: string;
  readonly threadCountFew: string;
  readonly threadCountOther: string;
  readonly phaseLabels: {
    readonly idle: string;
    readonly pairing: string;
    readonly connected: string;
    readonly "re-pairing": string;
    readonly outage: string;
    readonly "needs-sign-in": string;
    readonly refused: string;
  };
  readonly pairingHint: string;
  readonly rePairingHint: string;
  // {attempt} and {seconds} are formatted with Intl.NumberFormat.
  readonly outageHint: string;
  readonly needsSignInScope: string;
  readonly needsSignInSignedOut: string;
  readonly refusedReasons: {
    readonly unauthorized: string;
    readonly forbidden: string;
    readonly conflict: string;
    readonly "lease-revoked": string;
  };
  readonly credentialsClearedHint: string;
  readonly wipeFailedWarning: string;
  readonly actionErrorPrefix: string;
  readonly actionErrors: {
    readonly outage: string;
    readonly refused: string;
    readonly unknownEnvironment: string;
    readonly notConnected: string;
    readonly unexpected: string;
  };
}

export interface MenuText {
  readonly edit: string;
  readonly undo: string;
  readonly redo: string;
  readonly cut: string;
  readonly copy: string;
  readonly paste: string;
  readonly selectAll: string;
  readonly view: string;
  readonly status: string;
  readonly agentDesktop: string;
  readonly nativeChat: string;
  // The unified window's right panel, with Native Chat's flag, until its top bar has the toggle.
  readonly rightPanel: string;
  readonly back: string;
  readonly forward: string;
  readonly reload: string;
  readonly newTab: string;
  readonly closeTab: string;
  readonly nextTab: string;
  readonly previousTab: string;
  readonly moveTabLeft: string;
  readonly moveTabRight: string;
  readonly help: string;
  readonly about: string;
  // "{version}" is the whole version, "{statusKey}" the status column's key on this system.
  readonly aboutDetail: string;
  // Follows the version's sentence in aboutDetail for a nightly build.
  readonly aboutNightly: string;
  readonly checkUpdates: string;
  // "{version}" is the ready update's version.
  readonly restartToUpdate: string;
  readonly quit: string;
}

// The icon in the notification area and the notice when the window hides for the first time.
export interface TrayText {
  readonly open: string;
  // Opens the window with the app's status column.
  readonly status: string;
  readonly checkUpdates: string;
  // "{version}" is the ready update's version.
  readonly restartToUpdate: string;
  readonly agentDesktop: string;
  readonly stopAgent: string;
  // The icon's tooltip while an agent works.
  readonly workingTooltip: string;
  // The first line of the Mac's menu-bar menu, which shows only while an agent works.
  readonly working: string;
  readonly quit: string;
  readonly hiddenNotice: string;
}

// Agent Desktop in the window's column (docs/adr/0006, point 5). "{tool}", "{application}",
// "{reason}" and "{label}" stand for what the Device helper reports.
export interface DeviceText {
  readonly title: string;
  // The window's head and what "?" beside it says.
  readonly computer: string;
  // What the switch turns on, said in the window itself: full control, mouse and keyboard included.
  readonly computerLead: string;
  readonly computerHelp: string;
  // A system notice: a switch did not connect (its consent stays on), or one left on waits for
  // macOS's permissions.
  readonly offNotice: string;
  readonly permissionsNotice: string;
  // A system notice: the Mac's start at sign-in could not be set (MacLoginItem.ts).
  readonly loginItemFailed: string;
  readonly starting: string;
  readonly failed: string;
  // The connection to the helper was lost: whether an agent works is unknown, or the helper had
  // confirmed that every agent's work ended. A short sentence, and the details behind it.
  readonly lost: string;
  readonly lostConfirmed: string;
  readonly lostDetail: string;
  readonly lostConfirmedDetail: string;
  readonly noEnvironments: string;
  readonly add: string;
  // Shown directly under noEnvironments when the main window shows no Environment to add.
  readonly addHint: string;
  // One short state per switch (deviceLabel.rowState).
  readonly states: {
    readonly off: string;
    readonly signingIn: string;
    readonly connecting: string;
    readonly reconnecting: string;
    readonly connected: string;
    readonly working: string;
    readonly stopping: string;
    readonly error: string;
    readonly notOn: string;
    readonly unknown: string;
  };
  // The row of an agent at work, with the application when the helper names one.
  readonly workingTitle: string;
  readonly workingIn: string;
  readonly stop: string;
  readonly stopFailed: string;
  // The account at the window's foot. "{name}" stands for the name in the ID token.
  readonly signedIn: string;
  readonly signedInAs: string;
  readonly signedOut: string;
  readonly signOut: string;
  // A row's own menu: its address and Remove.
  readonly more: string;
  readonly address: string;
  readonly remove: string;
  readonly actionFailed: string;
  // "{name}" stands for the Environment's name.
  readonly switchLabel: string;
  readonly retry: string;
  // The paired utility's way out, in three steps behind "How to fix it".
  readonly howToFix: string;
  readonly pairedSteps: readonly [string, string, string];
  readonly technical: string;
  readonly copy: string;
  readonly copied: string;
  // Under a switch that waits for the account's sign-in: another browser or profile may finish it.
  readonly signInElsewhere: string;
  readonly copyAddress: string;
  readonly copyFailed: string;
  // "{code}" stands for the code of a refusal.
  readonly code: string;
  // Under a switch's problem: the problem is the outcome of the last attempt, from "{time}" (the
  // time of day, with the date when it was another day).
  readonly asOf: string;
  // After the sentence of an Environment Lazurio does not let this account connect to, for a
  // reason the app cannot know: who knows it.
  readonly whyAdmin: string;
  // The column's way into the Agent Desktop window, and the label of "?".
  readonly openWindow: string;
  readonly help: string;
  // Why a switch went off by itself: one short sentence, and the details behind it.
  readonly problems: SwitchProblemText;
  readonly problemDetails: SwitchProblemText;
  // macOS's permissions (docs/adr/0006, point 6): the guide, one step and one button at a time
  // (shared/macPermissions.ts). The names of System Settings are macOS's own (macOS 26.6.2's
  // tables, 2026-11-29); its list names the app by its file, Lazurio App.
  readonly permissions: {
    readonly label: string;
    readonly offerTitle: string;
    readonly offerText: string;
    readonly offerStart: string;
    readonly offerLater: string;
    // "{n}" is 1 or 2.
    readonly step: string;
    readonly accessibilityTitle: string;
    readonly accessibilityText: string;
    readonly screenTitle: string;
    // Before macOS's own question, which comes once.
    readonly screenAskText: string;
    readonly continue: string;
    // While macOS's question may be on the screen: which of its buttons to choose.
    readonly screenQuestion: string;
    // After it: the switch in System Settings, then macOS's Quit & Reopen.
    readonly screenAskedText: string;
    // The last step: one capture of the app's own, and macOS's question about direct access.
    readonly captureTitle: string;
    readonly captureText: string;
    readonly captureTry: string;
    readonly captureChecking: string;
    readonly captureFailed: string;
    readonly open: string;
    // The window's own ways when macOS's question did not show or the person chose Later.
    readonly noQuestion: string;
    readonly choseLater: string;
    readonly restart: string;
    readonly doneTitle: string;
    readonly doneText: string;
    readonly done: string;
    // Folded: an administrator's name and password that the person does not have (steps 1 and 2,
    // where a switch goes on in System Settings), a missing row, and a row switched on for another
    // build of the app.
    readonly help: string;
    readonly administrator: string;
    readonly missingRow: string;
    readonly otherBuild: string;
  };
}

interface SwitchProblemText {
  readonly signInFailed: string;
  readonly signedOut: string;
  readonly unknownEnvironment: string;
  readonly notPermitted: string;
  readonly notMember: string;
  readonly environmentStateConflict: string;
  readonly rejected: string;
  readonly helperUnavailable: string;
  // The helper did not confirm a channel's stop, so the app ended it and every channel with it.
  readonly stopNotConfirmed: string;
  readonly agentDesktopPaired: string;
  readonly agentDesktopCheckFailed: string;
  readonly handOverRefused: string;
  readonly computerNotPermitted: string;
  readonly badToken: string;
  readonly contractMismatch: string;
  readonly alreadyAttached: string;
  readonly upgradeRefused: string;
  readonly invalidAttachUrl: string;
  readonly other: string;
}

// The window's section about updates (docs/adr/0005). "{version}" stands for the version offered.
export interface UpdatesText {
  readonly title: string;
  readonly channel: string;
  readonly latest: string;
  readonly nightly: string;
  readonly floor: string;
  readonly unpackaged: string;
  readonly "macos-unsigned": string;
  readonly "linux-not-appimage": string;
  readonly idle: string;
  readonly checking: string;
  readonly downloading: string;
  readonly ready: string;
  // Windows, where a ready update installs at the next start (StartInstall.ts).
  readonly readyAtStart: string;
  readonly install: string;
  readonly installing: string;
  // While the app cannot reach the Device helper (its connection was lost).
  readonly readyWaitsForDevice: string;
  readonly installingWaitsForDevice: string;
  readonly restarting: string;
  readonly failed: string;
  // A quit or Restart could not install the ready version: a Mac that needs an
  // administrator, or another failure. The window's Restart tries again.
  readonly readyNeedsAdministrator: string;
  readonly readyNotInstalled: string;
  readonly readyNotInstalledAtStart: string;
  // Said once, at the next start.
  readonly noticeAdministrator: string;
  readonly noticeFailed: string;
  // The chosen channel has no release yet (docs/adr/0005, point 4: the person's choice stays).
  readonly noRelease: string;
  readonly channelNotSaved: string;
}

const cs: Text = {
  frame: { shared: "Sdílené", serviced: "Cizí Prostředí" },
  generation: "Generace",
  version: "Verze",
  helpers: "Pomocné programy",
  ready: "Běží",
  failed: "Nespustil se",
  tailnets: "Síť Organizace",
  noTailnets: "Žádná síť",
  addresses: "Adresy v síti",
  networkNotReadHelp: `${APP_NAME} nenačetla sítě vašeho účtu Lazurio a dál používá ty, které znala. Zkuste to znovu. Když se to opakuje, otevřete stav aplikace, zkopírujte ho a pošlete Adminovi své Organizace.`,
  networkSkippedHelp: `Lazurio zatím nezná adresy některých vašich sítí, takže je ${APP_NAME} nepřipojí. Ostatní sítě používá. Až adresy doplní Lazurio nebo Admin vaší Organizace, ${APP_NAME} je připojí po dalším přihlášení nebo spuštění.`,
  networkEmptyHelp:
    "Otevřete Přehled Organizace tady v okně a přihlaste se do něj. Pak zmáčkněte Zkusit znovu.",
  networksByControlServer:
    "Adresy sítě {names} vzala aplikace z jejího řídicího serveru, protože je Lazurio zatím nezná.",
  networkMissing: `Síť vaší Organizace zatím není nastavená. Přihlaste se účtem Lazurio, se kterým vás Admin přidal do Organizace; ${APP_NAME} pak síť načte a sama se spustí znovu. Když k účtu žádná síť nepatří, požádejte Admina své Organizace, aby vás přidal, a ${APP_NAME} spusťte znovu.`,
  networkFound: `Síť vaší Organizace je nastavená. ${APP_NAME} se teď spustí znovu a připojí se.`,
  networksChanged: `Sítě vašeho účtu Lazurio se změnily. ${APP_NAME} se teď spustí znovu.`,
  networkBarSteps: {
    reading: "Načítají se sítě vašeho účtu Lazurio…",
    notRead: "Sítě vašeho účtu Lazurio se nepodařilo načíst.",
    notReadBecause: {
      unreachable: "Přihlašovací služba Lazuria neodpověděla.",
      unauthorized: "Lazurio nepřijalo přihlášení, přihlaste se znovu.",
      unavailable: "Lazurio je teď nemůže přečíst.",
      inconsistent: "Záznamy Lazuria o vašich sítích nesedí.",
      unexpected: "Odpovědi Lazuria aplikace nerozumí.",
      refused: "Síť {names} má adresu, kterou aplikace nepřijme.",
      "not-saved": "Seznam nejde uložit na tento počítač.",
    },
    skippedOne: "Síť {names} zatím nejde použít, protože k ní Lazurio nezná adresy.",
    skippedMany: "Sítě {names} zatím nejdou použít, protože k nim Lazurio nezná adresy.",
    empty: "K vašemu účtu Lazurio zatím nepatří žádná síť Organizace.",
    signingIn: "Dokončete přihlášení v prohlížeči.",
    tryAgain: "Zkusit znovu",
    ownNetworks: "Přihlaste se účtem Lazurio, ať aplikace zná sítě vašich Organizací.",
    signInShort: "Přihlásit se",
    otherAccount: "Přihlášen jiný účet než minule",
    signOutUnfinished: "Odhlášení nedokončené",
    signOutUnfinishedActionNarrow: "Nedokončeno",
    signOutUnfinishedRetrying:
      "V aplikaci jste odhlášeni. Účet Lazurio ale přihlášení této aplikace zatím nezrušil. Aplikace to zkusí znovu, jinak přihlášení časem vyprší samo.",
    signOutUnfinishedExpires:
      "V aplikaci jste odhlášeni. Účet Lazurio ale přihlášení této aplikace zatím nezrušil. Přihlášení časem vyprší samo.",
    otherAccountAction: "Odhlásit a zkusit znovu",
    otherAccountActionShort: "Odhlásit",
    otherAccountActionNarrow: "Jiný účet",
    otherAccountDismiss: "Rozumím",
    otherAccountHelp:
      "Přihlášený účet: {name}. Když to není ten, kterým jste se chtěli přihlásit, odhlaste se a přihlaste se znovu.",
    copy: "Kopírovat adresu",
    copyShort: "Kopírovat",
    copied: "Zkopírováno",
    copyFailed: "Kopírování selhalo",
    copyFailedShort: "Selhalo",
  },
  networksSignIn: "Přihlásit se účtem Lazurio",
  networksSignInElsewhere: "Přihlásit v jiném prohlížeči",
  networksSignInElsewhereSteps:
    "Zkopírujte adresu přihlášení a otevřete ji v prohlížeči, kde se chcete přihlásit, třeba na jiném počítači. Po přihlášení se tam otevře stránka, která se nenačte (adresa začíná http://127.0.0.1). Celou její adresu zkopírujte a vložte sem.",
  networksSignInElsewhereField: "Adresa, na které přihlášení skončilo",
  networksSignInElsewhereFinish: "Dokončit přihlášení",
  networksSignInElsewhereWrong:
    "Tato adresa k tomuto přihlášení nepatří. Zkopírujte celou adresu z druhého prohlížeče.",
  networksSignInHint: `Přihlaste se účtem Lazurio a ${APP_NAME} připojí sítě vašich Organizací.`,
  networksSignInFailed: "Přihlášení se nepovedlo. Zkuste to prosím znovu.",
  accountSignedIn: "Přihlášeno k Lazuriu",
  accountSignOut: "Odhlásit",
  starting: "Připojuje se",
  "needs-login": "Čeká na přihlášení",
  running: "Připojeno",
  stopped: "Zastaveno",
  noKeystore: `Úložiště klíčů systému není dostupné, a proto se síť nespustila. Odemkněte ho (na Macu Klíčenku) a ${APP_NAME} spusťte znovu.`,
  keyInaccessible: {
    lead: `${APP_NAME} nemůže přečíst klíč této sítě, a proto se síť nespustila. Nic nemažte: zkontrolujte, že soubor patří vám, že ho jde číst a že disk funguje, a ${APP_NAME} spusťte znovu. Jde o tento soubor:`,
  },
  keyNotSaved: {
    lead: `${APP_NAME} nemůže uložit nový klíč této sítě, a proto se síť nespustila. Zkontrolujte, že do jeho složky jde zapisovat a že je na disku místo, a ${APP_NAME} spusťte znovu. Klíč patří do tohoto souboru:`,
  },
  keyUnreadable: {
    lead: `Úložiště klíčů systému neotevře klíč této sítě, a proto se síť nespustila. Pokud systém žádal o odemčení úložiště klíčů, povolte ho a ${APP_NAME} spusťte znovu. Když se klíč neotevře ani potom, ukončete ${APP_NAME}, smažte tento soubor a tuto složku a aplikaci spusťte znovu:`,
    after: "Počítač se pak do sítě přihlásí znovu a jako nové zařízení čeká na schválení.",
  },
  stateUnreadable: {
    lead: `Uložený stav této sítě nejde otevřít jeho klíčem, a proto se síť nespustila. Ukončete ${APP_NAME}, smažte tento soubor a tuto složku a aplikaci spusťte znovu:`,
    after: "Počítač se pak do sítě přihlásí znovu a jako nové zařízení čeká na schválení.",
  },
  waiting: {
    title: "Prostředí se zatím nenačetlo",
    lead: "Síť Organizace, ve které Prostředí běží, se zatím nepřipojila.",
    showStatus: "Zobrazit stav aplikace",
    signInTitle: "Přihlaste se k síti Organizace",
    signInLead:
      "Přihlášení k síti vaší Organizace se otevřelo ve vašem prohlížeči. Přihlaste se Lazurio účtem, se kterým vás Admin přidal do Organizace. Když prohlížeč napíše, že účet do Organizace nepatří, požádejte Admina své Organizace, aby vás přidal, a pak se přihlaste znovu.",
    signInAgain: "Otevřít přihlášení znovu",
    connectingTitle: "Připojuje se k síti Organizace",
    connectingLead: `Chvíli to potrvá. Jakmile bude síť připojená, ${APP_NAME} načte Prostředí sama.`,
    unreachableTitle: "Prostředí zatím neodpovídá",
    unreachableLead:
      "Počítač je v síti. Když čeká na schválení Adminem, Prostředí se po něm otevře samo.",
    keyTitle: "Síť Organizace se nespustila",
    keyUnopenedLead: `Systém neotevřel ${APP_NAME} uložený klíč sítě. Na Macu se to stane třeba po zamítnutí dotazu Klíčenky: ukončete ${APP_NAME}, spusťte ji znovu a na dotaz Klíčenky zadejte heslo k Macu a zvolte Vždy povolit. Když to nepomůže, otevřete stav aplikace: najdete v něm postup, jak síť obnovit.`,
    keyLead:
      "Aplikace nemohla v tomto počítači použít klíč nebo uložený stav sítě. Otevřete stav aplikace: najdete v něm důvod a postup, jak síť obnovit.",
  },
  page: {
    retry: "Zkusit znovu",
    retrying: "Zkouším znovu…",
    back: "Zpět na Přehled",
    failedTitles: {
      environment: "Prostředí se nenačetlo",
      application: "Aplikace se nenačetla",
      overview: "Přehled se nenačetl",
      page: "Stránka se nenačetla",
    },
    slowTitles: {
      environment: "Prostředí se načítá déle než obvykle",
      application: "Aplikace se načítá déle než obvykle",
      overview: "Přehled se načítá déle než obvykle",
      page: "Stránka se načítá déle než obvykle",
    },
    slowLead:
      "Adresa {host} zatím neodpověděla. Načítání běží dál a stránka se ukáže sama, jakmile odpoví.",
    reasons: {
      certificate: "Zabezpečené spojení s {host} se nepodařilo ověřit.",
      connection: "Spojení s {host} se přerušilo nebo nevzniklo.",
      redirects: "Stránka na {host} se pořád přesměrovává jinam.",
      "not-found": "Adresu {host} se nepodařilo najít.",
      timeout: "Adresa {host} neodpověděla včas.",
      other: "Stránku na {host} se nepodařilo načíst.",
    },
    code: "Kód chyby: {code}",
    proxyLead: `Síť aplikace ${APP_NAME} nepustila spojení s {host}, protože se nepodařilo ověřit.`,
    refusedTitle: "Tato adresa se v aplikaci neotevře",
    refusedLead: `Stránka chtěla přejít na {host}. ${APP_NAME} otevírá jen adresy Lazuria.`,
    browserTitle: "Stránka pokračuje v prohlížeči",
    browserLead: `${APP_NAME} otevřela {host} ve vašem prohlížeči. Až tam budete hotovi, zkuste to tady znovu.`,
    signInProviderTitle: "Přihlášení přes {service} v okně aplikace nefunguje",
    signInProviderLead:
      "{service} nedovolí přihlásit se uvnitř aplikace. Vraťte se na přihlášení GitHubu a přihlaste se e-mailem a heslem k GitHubu.",
    signInProviderBack: "Zpět na přihlášení GitHubu",
    signInExternalTitle: "Přihlášení přes {host} v okně aplikace nefunguje",
    signInExternalLead: `GitHub při přihlášení přesměroval na {host}. ${APP_NAME} tuto adresu ve svém okně neotevírá. Pokud to váš účet dovoluje, vraťte se na GitHub a přihlaste se e-mailem a heslem. Jinak se obraťte na Admina své Organizace.`,
    signInExternalNoBackLead: `GitHub při přihlášení přesměroval na {host}. ${APP_NAME} tuto adresu ve svém okně neotevírá. Obraťte se na Admina své Organizace.`,
    signInRequiredTitle: "Přihlášení přes GitHub",
    signInRequiredLead:
      "Tato stránka chce, abyste se přihlásili přes GitHub. Přihlášení v okně po čase vyprší, proto se ptá znovu. Po přihlášení se vrátíte na stránku, kterou jste otevřeli.",
    signInRequiredContinue: "Pokračovat na přihlášení",
    signInCallbackRefusedTitle: "Přihlášení se nedokončilo",
    signInCallbackRefusedLead: "Přihlášení do Prostředí se nepodařilo dokončit. Zkuste to znovu.",
    crashedTitles: {
      environment: "Stránka Prostředí přestala fungovat",
      application: "Aplikace přestala fungovat",
      overview: "Přehled přestal fungovat",
      page: "Stránka přestala fungovat",
    },
    networkTitle: "Síť vaší Organizace zatím není nastavená",
    networkLead: `Přihlaste se účtem Lazurio, se kterým vás Admin přidal do Organizace. ${APP_NAME} pak síť načte a sama se spustí znovu. Když k účtu žádná síť nepatří, požádejte Admina své Organizace, aby vás přidal, a ${APP_NAME} spusťte znovu.`,
    crashedLead: "Načtěte stránku znovu.",
    persists: "Když se to opakuje, otevřete stav aplikace, zkopírujte ho a pošlete podpoře.",
  },
  updates: {
    title: "Aktualizace",
    channel: "Kanál",
    latest: "Stabilní",
    nightly: "Noční (zkušební)",
    floor: `Na stabilní verzi přejdete, až vyjde stabilní verze novější než ta, kterou máte. Starší verzi ${APP_NAME} neinstaluje.`,
    unpackaged: "Vývojová verze se sama neaktualizuje.",
    "macos-unsigned": `Na Macu se ${APP_NAME} začne aktualizovat sama, až bude podepsaná certifikátem Apple. Do té doby novou verzi nainstalujte ručně.`,
    "linux-not-appimage": "Na Linuxu se sama aktualizuje jen verze AppImage.",
    idle: "Novější verze zatím není.",
    checking: "Hledá novou verzi…",
    downloading: "Stahuje verzi {version}…",
    ready: `Verze {version} je připravená. Nainstaluje se, až ${APP_NAME} ukončíte, nebo hned tlačítkem. Zavřením okna se aplikace neukončí.`,
    readyAtStart: `Verze {version} je připravená. Nainstaluje se při příštím spuštění ${APP_NAME}, nebo hned tlačítkem. Zavřením okna se aplikace neukončí.`,
    install: "Restartovat a aktualizovat",
    installing:
      "Instaluje verzi {version}. Pokud na počítači zrovna pracuje agent, počká, až skončí.",
    readyWaitsForDevice: `Verze {version} je připravená. Spojení s Agent Desktop se přerušilo, proto se nainstaluje až po novém spuštění ${APP_NAME}.`,
    installingWaitsForDevice: `Instalace verze {version} čeká na Agent Desktop, se kterým se přerušilo spojení. Ukončete ${APP_NAME} a spusťte ji znovu; aktualizace se nainstaluje později.`,
    restarting: "Restartuje se do verze {version}…",
    failed: `Aktualizace se nepovedla. ${APP_NAME} to zkusí znovu za hodinu.`,
    readyNeedsAdministrator: `Verze {version} čeká na instalaci. Na tomto Macu ji musí povolit správce: požádejte toho, kdo váš Mac spravuje, a pak zvolte Restartovat a aktualizovat. Do té doby ji ${APP_NAME} při ukončení nezkouší.`,
    readyNotInstalled: `Verze {version} se při ukončení nenainstalovala. Zkuste Restartovat a aktualizovat; do té doby ji ${APP_NAME} při ukončení nezkouší.`,
    readyNotInstalledAtStart: `Verze {version} se při spuštění nenainstalovala. Zkuste Restartovat a aktualizovat; do té doby ji ${APP_NAME} při spuštění nezkouší.`,
    noticeAdministrator: `Aktualizace na verzi {version} čeká: na tomto Macu ji musí povolit správce. Najdete ji ve stavu aplikace.`,
    noticeFailed: `Aktualizace na verzi {version} se nenainstalovala. Zkusit ji znovu můžete ve stavu aplikace.`,
    noRelease: `Vybraný kanál zatím nemá žádné vydání, takže se ${APP_NAME} nemá na co aktualizovat. Přepněte na druhý kanál, nebo počkejte na jeho první vydání.`,
    channelNotSaved: `Kanál se nepodařilo změnit. Zkontrolujte, že do složky dat ${APP_NAME} jde zapisovat, a zkuste to znovu.`,
  },
  device: {
    title: "Agent Desktop",
    computer: "Tento počítač",
    computerLead:
      "Zapnutý vypínač dá agentům z daného Prostředí plné ovládání tohoto počítače: vidí obrazovku, hýbou skutečnou myší a píšou na klávesnici. Platí, dokud ho nevypnete, i po restartu počítače. Agent pracuje s tím, co je na obrazovce, i s okny, která jsou zrovna navrchu. Co vidět nemá, předem zavřete. Dokud agent pracuje, je na konci lišty záložek tlačítko Zastavit.",
    computerHelp:
      "Agent pracuje jako vy: hýbe kurzorem, kliká, táhne a píše do okna, které je vpředu. Když na počítači pracuje agent, sami na něm nepracujte, nebo agenta nejdřív zastavte. Zastavit ukončí jeho práci kdykoli, na konci lišty záložek i v oznamovací oblasti; vypínač nechá zapnutý. Zapnutý vypínač platí, dokud ho tady nevypnete: aplikace se spouští po přihlášení k počítači a připojí se sama. Když se připojit nemůže, vypínač ukáže proč a přijde upozornění. Vypínače jsou jen v tomto okně. Webové Lazurio stav ukáže, ale nic nezapne.",
    offNotice:
      "Agent Desktop se k Prostředí {name} nepřipojil. Vypínač zůstává zapnutý, dokud ho nevypnete, a aplikace se připojí znovu při dalším spuštění. Otevřete okno Agent Desktop, uvidíte proč.",
    permissionsNotice:
      "Agent Desktop se k Prostředí {name} nepřipojí, dokud macOS nepovolí Zpřístupnění a Nahrávání obrazovky. Otevřete okno Agent Desktop.",
    loginItemFailed: `${APP_NAME} se po přihlášení k Macu sama nespustí, protože se to nepodařilo nastavit. Zapnuté vypínače se připojí, až ji otevřete.`,
    starting: "Spouští se…",
    failed: `Agent Desktop se nespustil. Spusťte ${APP_NAME} znovu.`,
    lost: "Nevíme, jestli agent ještě pracuje.",
    lostConfirmed: `Agent Desktop neodpovídá. Spusťte ${APP_NAME} znovu.`,
    lostDetail: `Spojení s Agent Desktop se přerušilo. Nevíme, jestli na tomto počítači ještě pracuje agent. Aktualizace se do té doby neinstaluje. Ukončete ${APP_NAME} a spusťte ji znovu.`,
    lostConfirmedDetail: `Spojení s Agent Desktop se přerušilo. Předtím potvrdil, že práce každého agenta skončila. Aktualizace se neinstaluje, dokud ${APP_NAME} neukončíte a nespustíte znovu.`,
    noEnvironments: "Zatím žádné Prostředí",
    add: "Přidat toto Prostředí",
    addHint:
      "Otevřete své Prostředí v hlavním okně a tady se objeví tlačítko Přidat toto Prostředí.",
    states: {
      off: "Vypnuto",
      signingIn: "Přihlaste se v prohlížeči",
      connecting: "Připojuje se",
      reconnecting: "Připojuje se znovu",
      connected: "Připojeno",
      working: "Agent pracuje",
      stopping: "Vypíná se",
      error: "Chyba",
      notOn: "Nepřipojeno",
      unknown: "Neznámý stav",
    },
    workingTitle: "Agent pracuje",
    workingIn: "Agent pracuje v aplikaci {application}",
    stop: "Zastavit",
    stopFailed: "Agenta se nepodařilo zastavit. Zkuste to znovu.",
    signedIn: "Přihlášeno",
    signedInAs: "Přihlášeno jako {name}",
    signedOut: "Nepřihlášeno, přihlásíte se při zapnutí",
    signOut: "Odhlásit",
    more: "Další akce",
    address: "Adresa",
    remove: "Odebrat Prostředí",
    actionFailed: "To se nepovedlo. Zkuste to znovu.",
    switchLabel: "Agenti z Prostředí {name} na tomto počítači",
    retry: "Zkusit znovu",
    howToFix: "Jak to opravit",
    pairedSteps: [
      "Ve starém Lazurio Agent Desktopu odeberte všechna Prostředí.",
      "Starý Lazurio Agent Desktop odinstalujte.",
      "Pokud už je pryč, smažte záznamy io.lazurio.agent-desktop ve Správci pověření (Windows) nebo v Klíčence (Mac). Pak vypínač zapněte znovu.",
    ],
    technical: "Technické podrobnosti",
    copy: "Kopírovat",
    copied: "Zkopírováno",
    signInElsewhere:
      "Přihlášení se otevřelo ve výchozím prohlížeči. Pro jiný prohlížeč nebo profil zkopírujte adresu a otevřete ji tam.",
    copyAddress: "Kopírovat adresu",
    copyFailed: "Kopírování selhalo",
    code: "Kód: {code}",
    asOf: "Stav z {time}",
    whyAdmin: "Proč, ví Admin Organizace.",
    openWindow: "Otevřít Agent Desktop",
    help: "Nápověda",
    problems: {
      signInFailed: "Přihlášení se nedokončilo.",
      signedOut: "Přihlášení k Lazurio účtu skončilo.",
      unknownEnvironment:
        "Lazurio toto Prostředí pro ovládání počítače nezná. U Osobních to zatím nejde.",
      notPermitted: "Lazurio tomuto účtu nedovolilo připojit počítač k tomuto Prostředí.",
      notMember: "Váš účet teď není aktivním členem Organizace tohoto Prostředí.",
      environmentStateConflict: "Prostředí se teď mění. Zkuste to později.",
      rejected: "Lazurio připojení odmítlo.",
      helperUnavailable: `Agent Desktop neodpovídá. Spusťte ${APP_NAME} znovu.`,
      stopNotConfirmed: `Agent Desktop byl ukončen. Zapnete ho po novém spuštění ${APP_NAME}.`,
      agentDesktopPaired: "Na tomto počítači zůstalo spárování starého Lazurio Agent Desktopu.",
      agentDesktopCheckFailed: "Nepodařilo se ověřit starý Lazurio Agent Desktop.",
      handOverRefused: "Prostředí nepřijalo povolení k připojení.",
      computerNotPermitted: "Prostředí tento počítač nepřijalo.",
      badToken: "Prostředí nepřijalo ověření od Lazuria.",
      contractMismatch: `Prostředí potřebuje novější ${APP_NAME}.`,
      alreadyAttached: "Počítač má k Prostředí ještě jiné spojení.",
      upgradeRefused: "Prostředí připojení odmítlo.",
      invalidAttachUrl: "Adresa Prostředí není platná. Odeberte ho a přidejte znovu.",
      other: "Prostředí připojení odmítlo.",
    },
    problemDetails: {
      signInFailed:
        "Přihlášení v prohlížeči se nedokončilo nebo ho Lazurio nepřijalo. Zapněte vypínač znovu a přihlaste se v prohlížeči.",
      signedOut:
        "Lazurio už nepřijímá přihlášení této aplikace, například proto, že skončila platnost nebo jste se odhlásili jinde. Zapněte vypínač znovu a přihlaste se.",
      // Auth answers 404 both for an Environment it does not know and for one that has not moved to
      // the new sign-in to Environments yet; the app cannot tell them apart, so the text fits both.
      unknownEnvironment:
        "U Osobních Prostředí ovládání počítače zatím nejde. U jiného Prostředí platí jedno ze dvou: buď ještě nepřešlo na nové přihlášení do Prostředí, nebo tato adresa žádnému Prostředí nepatří. Nechte vypínač vypnutý a zeptejte se Admina své Organizace, co z toho platí.",
      // Auth's `forbidden` is the same for every cause on purpose, so the text names them all; an
      // Environment that has not moved to the new sign-in is a 404 (unknownEnvironment), not this.
      notPermitted:
        "Agent Desktop jde zapnout jen pro Prostředí, které Lazurio vede jako vaše. U tohoto Prostředí to pro váš účet neplatí: buď patří někomu jinému, nebo není přidělené jen jednomu člověku, třeba proto, že je Týmové nebo bylo uvolněné. Aplikace nepozná, co z toho platí. Zeptejte se Admina své Organizace. Prostředí samo se v aplikaci otevírá jako obvykle.",
      notMember:
        "Lazurio vede toto Prostředí jako vaše, ale váš účet v jeho Organizaci teď není aktivním členem, proto počítač připojit nejde. Členství spravuje Admin Organizace.",
      environmentStateConflict:
        "Prostředí teď počítač připojit nemůže, například proto, že se zrovna mění nebo aktualizuje. Zapněte vypínač znovu později.",
      rejected:
        "Lazurio připojení odmítlo z jiného důvodu. Zapněte vypínač znovu. Když se to opakuje, odhlaste se a přihlaste znovu.",
      helperUnavailable: `Pomocný proces Agent Desktop připojení nepřevzal. Ukončete ${APP_NAME} a spusťte ji znovu.`,
      stopNotConfirmed: `Agent Desktop nepotvrdil vypnutí, a proto ho ${APP_NAME} ukončila i se všemi připojeními. Žádný agent teď na tomto počítači nepracuje. Agent Desktop znovu zapnete, až ${APP_NAME} ukončíte a spustíte znovu.`,
      agentDesktopPaired:
        "Dřívější utilita Lazurio Agent Desktop nechala v úložišti klíčů záznamy io.lazurio.agent-desktop, a dokud tam jsou, aplikace se k žádnému Prostředí nepřipojí.",
      agentDesktopCheckFailed:
        "Nepodařilo se ověřit, jestli je na tomto počítači spárovaná dřívější utilita Lazurio Agent Desktop (záznamy io.lazurio.agent-desktop v úložišti klíčů). Na Macu odemkněte Klíčenku a vypínač zapněte znovu.",
      handOverRefused:
        "Brána Prostředí nepřijala jednorázové povolení k připojení (HTTP 401), například proto, že mezitím vypršelo. Zapněte vypínač znovu.",
      computerNotPermitted:
        "Brána Prostředí tento počítač nepřijala (HTTP 403). Počítač musí být schválené zařízení vaší Organizace a Prostředí musí být přiřazené vám. Schválení zařízení vyřídí Admin vaší Organizace.",
      badToken:
        "Prostředí nepřijalo ověření, které mu poslala brána od Lazuria. Zapněte vypínač znovu.",
      contractMismatch: `Prostředí odpovídá jinou verzí připojení, než zná tato aplikace. Aktualizujte ${APP_NAME} a vypínač zapněte znovu.`,
      alreadyAttached:
        "Prostředí ještě obsluhuje předchozí spojení z tohoto počítače, které skončí samo do minuty. Počkejte minutu a vypínač zapněte znovu.",
      upgradeRefused:
        "Prostředí odmítlo připojení s kódem uvedeným níže. Zapněte vypínač později znovu. Když se to opakuje, pošlete kód Adminovi své Organizace.",
      invalidAttachUrl:
        "Adresa tohoto Prostředí není ta, ke které se Agent Desktop připojuje. Odeberte ho a přidejte znovu ze stránky jeho Lazuria.",
      other:
        "Prostředí odmítlo připojení s kódem uvedeným níže. Když se to opakuje, pošlete kód Adminovi své Organizace.",
    },
    permissions: {
      label: "Povolení macOS",
      offerTitle: "Chcete, aby agent mohl pracovat na tomto Macu?",
      offerText:
        "Mac k tomu potřebuje vaše povolení, nastavíte je za pár minut. Pracovat bude agent smět, až když ho pustíte vypínačem u Prostředí.",
      offerStart: "Nastavit",
      offerLater: "Teď ne",
      step: "Krok {n} ze 3",
      accessibilityTitle: "Ovládání počítače",
      accessibilityText:
        "Klikněte na Otevřít Nastavení systému. V části Zpřístupnění zapněte Lazurio App a vraťte se sem.",
      screenTitle: "Záznam obrazovky",
      screenAskText:
        "Klikněte na Pokračovat. Mac se zeptá: v jeho okně zvolte Otevřít Nastavení systému.",
      continue: "Pokračovat",
      screenQuestion: "V okně Macu zvolte Otevřít Nastavení systému.",
      screenAskedText:
        "V části Záznam obrazovky a systémového zvuku zapněte Lazurio App. Mac pak nabídne Ukončit a znovu spustit: zvolte to a aplikace se otevře znovu.",
      captureTitle: "Ověření",
      captureText:
        "Klikněte na Vyzkoušet. Mac se může zeptat, jestli „Lazurio App“ smí obejít výběr soukromého okna a získat přímý přístup k obrazovce a zvuku. Pokud se zeptá, zvolte v jeho okně Povolit.",
      captureTry: "Vyzkoušet",
      captureChecking: "Čeká se na vaši odpověď v okně Macu, nejvýš tři minuty.",
      captureFailed:
        "Nepovedlo se. Pokud jste zvolili Otevřít Nastavení systému nebo okno Macu zavřeli, vraťte se sem, klikněte znovu na Vyzkoušet a zvolte Povolit.",
      open: "Otevřít Nastavení systému",
      noQuestion: "Okno Macu se neukázalo?",
      choseLater: "Zvolili jste Později?",
      restart: `Znovu otevřít ${APP_NAME}`,
      doneTitle: "Hotovo",
      doneText:
        "Agent teď na tomto Macu může pracovat, až ho pustíte vypínačem u Prostředí, které sem přidáte z jeho Lazuria otevřeného v hlavním okně. Kdykoli ho zastavíte tlačítkem Zastavit.",
      done: "Hotovo",
      help: "Nejde to?",
      administrator:
        "Mac chce jméno a heslo správce, a vy je nemáte? Požádejte toho, kdo váš Mac spravuje: zapne Lazurio App v Nastavení systému za vás.",
      missingRow:
        "Lazurio App v seznamu chybí? Klikněte pod seznamem na + a vyberte Lazurio App ve složce Aplikace.",
      otherBuild:
        "Lazurio App je v seznamu zapnutá, a přesto to nejde? Mac nejspíš drží povolení pro starší verzi aplikace. Vyberte Lazurio App, odeberte ji tlačítkem − a přidejte znovu tlačítkem +.",
    },
  },
  tray: {
    open: `Otevřít ${APP_NAME}`,
    status: "Stav aplikace",
    checkUpdates: "Zkontrolovat aktualizace…",
    restartToUpdate: "Restartovat a aktualizovat na {version}",
    agentDesktop: "Agent Desktop…",
    stopAgent: "Zastavit agenta",
    workingTooltip: `${APP_NAME}: agent pracuje na tomto počítači`,
    working: "Agent pracuje",
    quit: `Ukončit ${APP_NAME}`,
    hiddenNotice: `${APP_NAME} běží dál v oznamovací oblasti. Zapnutý Agent Desktop zůstává připojený. Ukončíte ji přes ikonu v oznamovací oblasti.`,
  },
  status: {
    title: "Stav aplikace",
    hide: "Skrýt",
    close: "Zavřít",
    copy: "Kopírovat stav",
    copied: "Stav je zkopírovaný. Vložte ho do zprávy.",
    copyFailed: "Stav se nepodařilo zkopírovat.",
    details: "Technické podrobnosti",
  },
  browser: {
    failed: "Prohlížeč se nepodařilo otevřít. Zkopírujte adresu a otevřete ji v prohlížeči sami.",
    copy: "Kopírovat adresu",
    close: "Zavřít",
  },
  contextMenu: {
    cut: "Vyjmout",
    copy: "Kopírovat",
    paste: "Vložit",
    selectAll: "Vybrat vše",
    copyLink: "Kopírovat adresu odkazu",
    openInBrowser: "Otevřít v prohlížeči",
  },
  tabs: {
    strip: "Záložky",
    back: "Zpět",
    forward: "Vpřed",
    reload: "Obnovit",
    newTab: "Nová záložka",
    close: "Zavřít záložku {title}",
    download: {
      saving: "Stahuje se do složky {folder}: {name}",
      saved: "Staženo do složky {folder}: {name}",
      failed: "Nepodařilo se stáhnout: {name}",
      show: "Zobrazit ve složce",
    },
    noPage: "Žádná otevřená stránka",
    microphone: {
      icon: "Mikrofon nepovolen",
      title: "Mikrofon",
      text: "Lazurio App této stránce nepovolila mikrofon.",
    },
    label: {
      help: "Nápověda",
      agent: "Agent pracuje",
      stop: "Zastavit",
      stopAgent: "Zastavit agenta",
      stopFailed: "Nezastaveno",
      notSignedIn: "Sítě nepřipojené",
      signingIn: "Přihlášení v prohlížeči",
      signInFailed: "Přihlášení se nedokončilo",
      reading: "Načítají se sítě",
      notRead: "Sítě se nenačetly",
      skipped: "Některé sítě chybí",
      empty: "Žádná síť",
      notSetUp: "Síť není nastavená",
      version: "Lazurio App {version}",
      install: "Aktualizovat",
    },
    bubble: {
      title: "Stav",
      close: "Zavřít",
      ok: "Vše v pořádku",
      appStatus: "Stav aplikace",
      agentTitle: "Agent pracuje",
      agentText: "Agent z Prostředí {label} ovládá tento počítač.",
      networkTitle: "Sítě Organizací",
      networkSignIn:
        "Aplikace zatím nezná sítě vašich Organizací. Najde je po přihlášení k vašemu účtu Lazurio. Na stránce Lazuria jste přihlášeni zvlášť.",
      whatToDo: "Co dělat",
      updateTitle: "Aktualizace",
      updateAdministrator:
        "Lazurio App {version} čeká na instalaci: na tomto Macu ji musí povolit správce.",
      updateFailed: "Lazurio App {version} se nenainstalovala.",
      updateReady: "Lazurio App {version} se nainstaluje, až aplikaci ukončíte.",
      updateReadyAtStart: `Lazurio App {version} se nainstaluje při příštím spuštění ${APP_NAME}.`,
    },
    apps: {
      apps: "Aplikace",
      settings: "Nastavení",
      chat: "Chat",
      automations: "Automatizace",
      overview: "Přehled Organizace",
      "sign-in": "Přihlášení",
      new: "Nová záložka",
      lazurio: "Lazurio",
    },
  },
  menu: {
    edit: "Úpravy",
    undo: "Zpět",
    redo: "Znovu",
    cut: "Vyjmout",
    copy: "Kopírovat",
    paste: "Vložit",
    selectAll: "Vybrat vše",
    view: "Zobrazit",
    status: "Stav aplikace",
    agentDesktop: "Agent Desktop…",
    nativeChat: "Chat…",
    rightPanel: "Pravý panel",
    back: "Zpět",
    forward: "Vpřed",
    reload: "Znovu načíst stránku",
    newTab: "Nová záložka",
    closeTab: "Zavřít záložku",
    nextTab: "Další záložka",
    previousTab: "Předchozí záložka",
    moveTabLeft: "Přesunout záložku doleva",
    moveTabRight: "Přesunout záložku doprava",
    help: "Nápověda",
    about: `O aplikaci ${APP_NAME}`,
    aboutDetail: "Verze {version}. Stav aplikace ukáže Zobrazit → Stav aplikace ({statusKey}).",
    aboutNightly: "Noční (zkušební) verze.",
    checkUpdates: "Zkontrolovat aktualizace…",
    restartToUpdate: "Restartovat a aktualizovat na {version}",
    quit: `Ukončit ${APP_NAME}`,
  },
  nativeChat: {
    title: "Chat",
    subtitle: "Vyberte Prostředí, ke kterému se chcete v Chatu připojit.",
    refresh: "Obnovit stav",
    unavailableTitle: "Chat není v tomto okně dostupný",
    unavailableLead: "Toto okno teď nemá spojení s Chatem. Otevřete Chat znovu z nabídky Zobrazit.",
    availableHeading: "Dostupná Prostředí",
    connectedHeading: "Připojení",
    noEnvironmentsTitle: "Zatím tu není žádné Prostředí",
    noEnvironmentsLead:
      "Otevřete své Prostředí v hlavním okně Lazuria. Pak se tady objeví k připojení.",
    connectButton: "Připojit",
    reconnectButton: "Připojit znovu",
    connectingButton: "Připojování…",
    disconnectButton: "Odpojit",
    removeButton: "Odebrat",
    threadsLabel: "Vlákna",
    threadsEmpty: "V tomto Prostředí zatím nejsou žádná vlákna.",
    threadsLoadFailed:
      "Seznam vláken se teď nepodařilo načíst. Aplikace to zkusí znovu automaticky, nebo můžete stav obnovit ručně.",
    threadsSnapshotTruncated:
      "Přehled je moc velký, načetla se jen část vláken. Když vlákno nenajdete podle názvu, zkuste hledat text z jeho zpráv.",
    loadOlderThreadsButton: "Načíst starší vlákna",
    loadOlderThreadsWithCount: "Načíst starší vlákna (zbývá {count})",
    olderThreadsLoadFailed: "Starší vlákna se teď nepodařilo načíst. Zkuste to prosím znovu.",
    searchThreadsLabel: "Hledat ve vláknech",
    searchThreadsPlaceholder: "Zadejte alespoň 2 znaky…",
    searchThreadsButton: "Hledat",
    clearSearchButton: "Zrušit hledání",
    searchThreadsTooShort: "Pro hledání zadejte alespoň 2 znaky.",
    searchThreadsEmpty: "Žádné vlákno tomuto hledání neodpovídá.",
    searchThreadsFailed: "Vyhledávání vláken se teď nezdařilo. Zkuste to prosím znovu.",
    untitledThread: "Vlákno bez názvu",
    messageLabelSelected: "Zpráva do vlákna {thread}",
    messageLabelNoThread: "Zpráva (vyberte vlákno výše)",
    messagePlaceholder: "Napište zprávu…",
    sendButton: "Odeslat zprávu",
    threadCountOne: "{count} vlákno",
    threadCountFew: "{count} vlákna",
    threadCountOther: "{count} vláken",
    phaseLabels: {
      idle: "Odpojeno",
      pairing: "Připojování…",
      connected: "Připojeno",
      "re-pairing": "Obnovování relace…",
      outage: "Dočasný výpadek",
      "needs-sign-in": "Vyžaduje přihlášení",
      refused: "Přístup odepřen",
    },
    pairingHint: "Připojuje se k Prostředí přes síť Organizace.",
    rePairingHint: "Relace se obnovuje na pozadí. Rozpracované zprávy zůstávají zachované.",
    outageHint: "Spojení se teď nezdařilo (pokus {attempt}). Další pokus proběhne za {seconds} s.",
    needsSignInScope:
      "Toto přihlášení zatím nezahrnuje oprávnění pro Chat. Přihlaste se prosím v Lazurio App znovu.",
    needsSignInSignedOut:
      "Nejste přihlášení k účtu Lazurio. Přihlaste se v hlavním okně Lazurio App.",
    refusedReasons: {
      unauthorized: "Prostředí odmítlo přihlášení (401).",
      forbidden: "K tomuto Prostředí nemáte přístup (403). Požádejte Admina Organizace.",
      conflict: "Prostředí teď nemůže přijmout připojení (409).",
      "lease-revoked": "Přístup k tomuto Prostředí byl odebrán a spojení bylo ukončeno.",
    },
    credentialsClearedHint: "Uložené přihlašovací údaje pro toto Prostředí byly smazány.",
    wipeFailedWarning:
      "Uložené přihlašovací údaje teď nejde spravovat ani bezpečně odstranit z tohoto počítače. Aplikace to zkusí znovu automaticky, při dalším spuštění i při dalším připojení. Pokud toto varování nezmizí, kontaktujte Admina Organizace.",
    actionErrorPrefix: "Operace se nezdařila",
    actionErrors: {
      outage: "Spojení s Prostředím se nepodařilo. Zkuste to znovu.",
      refused: "Prostředí připojení odmítlo.",
      unknownEnvironment:
        "Toto Prostředí teď není v seznamu dostupné. Obnovte stav a zkuste to znovu.",
      notConnected: "Prostředí teď není připojené.",
      unexpected: "Akci se nepodařilo dokončit. Zkuste to znovu.",
    },
  },
};

const en: Text = {
  frame: { shared: "Shared", serviced: "Someone else's Environment" },
  generation: "Generation",
  version: "Version",
  helpers: "Helper programs",
  ready: "Running",
  failed: "Did not start",
  tailnets: "Organization networks",
  noTailnets: "No network",
  addresses: "Addresses in the network",
  networkNotReadHelp: `${APP_NAME} could not read the networks of your Lazurio account and keeps using the ones it knew. Try again. If it keeps happening, open the app's status, copy it and send it to your Organization's Admin.`,
  networkSkippedHelp: `Lazurio does not know the addresses of some of your networks yet, so ${APP_NAME} does not join them. It uses your other networks. Once Lazurio or your Organization's Admin adds the addresses, ${APP_NAME} joins them after the next sign-in or start.`,
  networkEmptyHelp:
    "Open the Organization's Overview here in the window and sign in to it. Then press Try again.",
  networksByControlServer:
    "The app took the addresses of the network {names} from its control server, because Lazurio does not know them yet.",
  networkMissing: `Your Organization's network is not set up yet. Sign in with the Lazurio account your Admin added to the Organization; ${APP_NAME} then reads the network and starts again by itself. If no network belongs to the account, ask your Organization's Admin to add you, then start ${APP_NAME} again.`,
  networkFound: `Your Organization's network is set up. ${APP_NAME} starts again now and connects.`,
  networksChanged: `The networks of your Lazurio account changed. ${APP_NAME} starts again now.`,
  networkBarSteps: {
    reading: "Reading the networks of your Lazurio account…",
    notRead: "The networks of your Lazurio account could not be read.",
    notReadBecause: {
      unreachable: "Lazurio's sign-in service did not answer.",
      unauthorized: "Lazurio did not accept the sign-in. Sign in again.",
      unavailable: "Lazurio cannot read them right now.",
      inconsistent: "Lazurio's records of your networks do not match.",
      unexpected: "The app does not understand Lazurio's answer.",
      refused: "The network {names} has an address the app does not accept.",
      "not-saved": "The list cannot be saved on this computer.",
    },
    skippedOne:
      "The network {names} cannot be used yet, because Lazurio does not know its addresses.",
    skippedMany:
      "The networks {names} cannot be used yet, because Lazurio does not know their addresses.",
    empty: "No Organization's network belongs to your Lazurio account yet.",
    signingIn: "Finish the sign-in in your browser.",
    tryAgain: "Try again",
    ownNetworks: "Sign in with your Lazurio account so the app knows your Organizations' networks.",
    signInShort: "Sign in",
    otherAccount: "A different account than last time",
    signOutUnfinished: "Sign-out not finished",
    signOutUnfinishedActionNarrow: "Unfinished",
    signOutUnfinishedRetrying:
      "You are signed out in the app. Your Lazurio account has not ended this app's sign-in yet. The app will try again; otherwise the sign-in will expire on its own.",
    signOutUnfinishedExpires:
      "You are signed out in the app. Your Lazurio account has not ended this app's sign-in yet. The sign-in will expire on its own.",
    otherAccountAction: "Sign out and try again",
    otherAccountActionShort: "Sign out",
    otherAccountActionNarrow: "Other account",
    otherAccountDismiss: "Got it",
    otherAccountHelp:
      "Signed-in account: {name}. If it is not the one you meant to sign in with, sign out and sign in again.",
    copy: "Copy address",
    copyShort: "Copy",
    copied: "Copied",
    copyFailed: "Copy failed",
    copyFailedShort: "Failed",
  },
  networksSignIn: "Sign in with Lazurio",
  networksSignInElsewhere: "Sign in in another browser",
  networksSignInElsewhereSteps:
    "Copy the sign-in address and open it in the browser you want to sign in with, for example on another computer. After the sign-in it shows a page that does not load (its address starts with http://127.0.0.1). Copy that whole address and paste it here.",
  networksSignInElsewhereField: "The address the sign-in ended on",
  networksSignInElsewhereFinish: "Finish the sign-in",
  networksSignInElsewhereWrong:
    "This address does not belong to this sign-in. Copy the whole address from the other browser.",
  networksSignInHint: `Sign in with your Lazurio account and ${APP_NAME} joins your Organizations' networks.`,
  networksSignInFailed: "The sign-in did not work. Please try again.",
  accountSignedIn: "Signed in to Lazurio",
  accountSignOut: "Sign out",
  starting: "Connecting",
  "needs-login": "Waiting for sign-in",
  running: "Connected",
  stopped: "Stopped",
  noKeystore: `The system's keystore is not available, so the network did not start. Unlock it (the Keychain on a Mac) and start ${APP_NAME} again.`,
  keyInaccessible: {
    lead: `${APP_NAME} cannot read the key of this network, so the network did not start. Delete nothing: check that the file is yours, that it can be read and that the disk works, then start ${APP_NAME} again. This is the file:`,
  },
  keyNotSaved: {
    lead: `${APP_NAME} cannot save a new key for this network, so the network did not start. Check that its folder can be written and that the disk has space, then start ${APP_NAME} again. The key belongs in this file:`,
  },
  keyUnreadable: {
    lead: `The system's keystore does not open the key of this network, so the network did not start. If the system asked to unlock its keystore, allow it and start ${APP_NAME} again. If the key still does not open, quit ${APP_NAME}, delete this file and this folder, and start the app again:`,
    after:
      "The computer then signs in to the network again and waits for approval as a new device.",
  },
  stateUnreadable: {
    lead: `The saved state of this network does not open with its key, so the network did not start. Quit ${APP_NAME}, delete this file and this folder, and start the app again:`,
    after:
      "The computer then signs in to the network again and waits for approval as a new device.",
  },
  waiting: {
    title: "The Environment has not loaded yet",
    lead: "The Organization's network the Environment runs in is not connected yet.",
    showStatus: "Show the app's status",
    signInTitle: "Sign in to your Organization's network",
    signInLead:
      "The sign-in to your Organization's network opened in your browser. Sign in with the Lazurio account your Admin added to the Organization. If the browser says that the account does not belong to the Organization, ask your Organization's Admin to add you, then sign in again.",
    signInAgain: "Open the sign-in again",
    connectingTitle: "Connecting to your Organization's network",
    connectingLead: `This takes a moment. Once the network is connected, ${APP_NAME} loads the Environment by itself.`,
    unreachableTitle: "The Environment does not answer yet",
    unreachableLead:
      "This computer is in the network. If it waits for the Admin's approval, the Environment opens by itself once approved.",
    keyTitle: "Your Organization's network did not start",
    keyUnopenedLead: `The system did not open ${APP_NAME}'s saved network key. On a Mac this happens, for example, after the Keychain's prompt was denied: quit ${APP_NAME}, start it again, and at the Keychain's prompt enter your Mac's password and choose Always Allow. If that does not help, open the app's status: it shows how to restore the network.`,
    keyLead:
      "The app could not use the network's key or saved state on this computer. Open the app's status: it shows the reason and how to restore the network.",
  },
  page: {
    retry: "Try again",
    retrying: "Trying again…",
    back: "Back to the Overview",
    failedTitles: {
      environment: "The Environment did not load",
      application: "The Application did not load",
      overview: "The Overview did not load",
      page: "The page did not load",
    },
    slowTitles: {
      environment: "The Environment is taking longer than usual",
      application: "The Application is taking longer than usual",
      overview: "The Overview is taking longer than usual",
      page: "The page is taking longer than usual",
    },
    slowLead:
      "{host} has not answered yet. Loading continues, and the page will show as soon as it answers.",
    reasons: {
      certificate: "The secure connection to {host} could not be verified.",
      connection: "The connection to {host} broke or could not be made.",
      redirects: "The page at {host} keeps redirecting elsewhere.",
      "not-found": "The address {host} could not be found.",
      timeout: "{host} did not answer in time.",
      other: "The page at {host} could not be loaded.",
    },
    code: "Error code: {code}",
    proxyLead: `${APP_NAME}'s network did not let the connection to {host} through, because it could not be verified.`,
    refusedTitle: "This address does not open in the app",
    refusedLead: `The page wanted to go to {host}. ${APP_NAME} opens only Lazurio's addresses.`,
    browserTitle: "The page continues in your browser",
    browserLead: `${APP_NAME} opened {host} in your browser. When you are done there, try again here.`,
    signInProviderTitle: "Signing in with {service} does not work in the app's window",
    signInProviderLead:
      "{service} does not allow signing in inside an app. Return to GitHub's sign-in and sign in with your GitHub email and password.",
    signInProviderBack: "Back to GitHub sign-in",
    signInExternalTitle: "Signing in with {host} does not work in the app's window",
    signInExternalLead: `GitHub redirected sign-in to {host}. ${APP_NAME} does not open this address in its window. If your account allows it, return to GitHub and sign in with your email and password. Otherwise, ask your Organization's Admin.`,
    signInExternalNoBackLead: `GitHub redirected sign-in to {host}. ${APP_NAME} does not open this address in its window. Ask your Organization's Admin.`,
    signInRequiredTitle: "Sign in with GitHub",
    signInRequiredLead:
      "This page asks you to sign in with GitHub. Sign-in in the window ends after a while, so it asks again. Once you sign in, you return to the page you opened.",
    signInRequiredContinue: "Continue to sign-in",
    signInCallbackRefusedTitle: "Sign-in did not finish",
    signInCallbackRefusedLead: "Signing in to the Environment did not finish. Please try again.",
    crashedTitles: {
      environment: "The Environment's page stopped working",
      application: "The Application stopped working",
      overview: "The Overview stopped working",
      page: "The page stopped working",
    },
    networkTitle: "Your Organization's network is not set up yet",
    networkLead: `Sign in with the Lazurio account your Admin added to the Organization. ${APP_NAME} then reads the network and starts again by itself. If no network belongs to the account, ask your Organization's Admin to add you, then start ${APP_NAME} again.`,
    crashedLead: "Please load it again.",
    persists: "If it keeps happening, open the app's status, copy it and send it to support.",
  },
  updates: {
    title: "Updates",
    channel: "Channel",
    latest: "Stable",
    nightly: "Nightly (preview)",
    floor: `You move to the stable channel once a stable version newer than yours is out. ${APP_NAME} never installs an older version.`,
    unpackaged: "A development build does not update itself.",
    "macos-unsigned": `On a Mac, ${APP_NAME} starts updating itself once it is signed with an Apple certificate. Until then, install a new version by hand.`,
    "linux-not-appimage": "On Linux, only the AppImage updates itself.",
    idle: "No newer version yet.",
    checking: "Looking for a new version…",
    downloading: "Downloading version {version}…",
    ready: `Version {version} is ready. It installs when you quit ${APP_NAME}, or now with the button. Closing the window does not quit the app.`,
    readyAtStart: `Version {version} is ready. It installs the next time ${APP_NAME} starts, or now with the button. Closing the window does not quit the app.`,
    install: "Restart and update",
    installing:
      "Installing version {version}. If an agent is working on the computer, it waits until the agent is done.",
    readyWaitsForDevice: `Version {version} is ready. The connection to Agent Desktop was lost, so it installs only after ${APP_NAME} starts again.`,
    installingWaitsForDevice: `Installing version {version} waits for Agent Desktop, whose connection was lost. Quit ${APP_NAME} and start it again; the update installs later.`,
    restarting: "Restarting into version {version}…",
    failed: `The update did not work. ${APP_NAME} tries again in an hour.`,
    readyNeedsAdministrator: `Version {version} is waiting to install. On this Mac an administrator has to allow it: ask whoever manages your Mac, then choose Restart and update. Until then ${APP_NAME} does not try it when you quit.`,
    readyNotInstalled: `Version {version} did not install when you quit. Try Restart and update; until then ${APP_NAME} does not try it when you quit.`,
    readyNotInstalledAtStart: `Version {version} did not install when ${APP_NAME} started. Try Restart and update; until then ${APP_NAME} does not try it at a start.`,
    noticeAdministrator: `The update to version {version} is waiting: on this Mac an administrator has to allow it. You find it in the app's status.`,
    noticeFailed: `The update to version {version} did not install. You can try it again in the app's status.`,
    noRelease: `The chosen channel has no release yet, so ${APP_NAME} has nothing to update to. Switch to the other channel, or wait for its first release.`,
    channelNotSaved: `The channel could not be changed. Check that the data folder of ${APP_NAME} can be written, and try again.`,
  },
  device: {
    title: "Agent Desktop",
    computer: "This computer",
    computerLead:
      "A switch that is on gives agents from that Environment full control of this computer: they see the screen, move the real mouse and type on the keyboard. It stays on until you turn it off, also after the computer restarts. The agent works with what is on the screen, including whatever window is on top. Close what it should not see first. While an agent works, Stop is at the end of the tab strip.",
    computerHelp:
      "An agent works the way you do: it moves the pointer, clicks, drags and types into the window in front. While an agent works on the computer, do not use it yourself, or stop the agent first. Stop ends its work at any time, at the end of the tab strip and in the notification area; the switch stays on. A switch that is on stays on until you turn it off here: the app starts when you sign in to the computer and connects by itself. When it cannot connect, the switch shows why and a notice comes. The switches are only in this window. The web Lazurio shows their state but turns nothing on.",
    offNotice:
      "Agent Desktop did not connect to the Environment {name}. Its switch stays on until you turn it off, and the app connects again at its next start. Open the Agent Desktop window to see why.",
    permissionsNotice:
      "Agent Desktop does not connect to the Environment {name} until macOS allows Accessibility and Screen Recording. Open the Agent Desktop window.",
    loginItemFailed: `${APP_NAME} does not start by itself when you sign in to the Mac, because that could not be set. The switches that are on connect once you open it.`,
    starting: "Starting…",
    failed: `Agent Desktop did not start. Start ${APP_NAME} again.`,
    lost: "It is not known whether an agent is still working.",
    lostConfirmed: `Agent Desktop is not answering. Start ${APP_NAME} again.`,
    lostDetail: `The connection to Agent Desktop was lost. It is not known whether an agent is still working on this computer. Updates do not install until then. Quit ${APP_NAME} and start it again.`,
    lostConfirmedDetail: `The connection to Agent Desktop was lost. Before that it confirmed that every agent's work had ended. Updates do not install until you quit ${APP_NAME} and start it again.`,
    noEnvironments: "No Environment yet",
    add: "Add this Environment",
    addHint: "Open your Environment in the main window, and Add this Environment will appear here.",
    states: {
      off: "Off",
      signingIn: "Sign in in your browser",
      connecting: "Connecting",
      reconnecting: "Reconnecting",
      connected: "Connected",
      working: "Agent working",
      stopping: "Turning off",
      error: "Error",
      notOn: "Not connected",
      unknown: "State unknown",
    },
    workingTitle: "An agent is working",
    workingIn: "An agent is working in {application}",
    stop: "Stop",
    stopFailed: "The agent could not be stopped. Try again.",
    signedIn: "Signed in",
    signedInAs: "Signed in as {name}",
    signedOut: "Not signed in; you sign in when you turn a switch on",
    signOut: "Sign out",
    more: "More actions",
    address: "Address",
    remove: "Remove Environment",
    actionFailed: "That did not work. Try again.",
    switchLabel: "Agents from the Environment {name} on this computer",
    retry: "Try again",
    howToFix: "How to fix it",
    pairedSteps: [
      "In the old Lazurio Agent Desktop, remove every Environment.",
      "Uninstall the old Lazurio Agent Desktop.",
      "If it is already gone, delete the io.lazurio.agent-desktop entries in Credential Manager (Windows) or Keychain Access (Mac). Then turn the switch on again.",
    ],
    technical: "Technical details",
    copy: "Copy",
    copied: "Copied",
    signInElsewhere:
      "The sign-in opened in your default browser. For another browser or profile, copy the address and open it there.",
    copyAddress: "Copy address",
    copyFailed: "Copy failed",
    code: "Code: {code}",
    asOf: "As of {time}",
    whyAdmin: "Your Organization's Admin knows why.",
    openWindow: "Open Agent Desktop",
    help: "Help",
    problems: {
      signInFailed: "The sign-in did not finish.",
      signedOut: "Your sign-in to your Lazurio account ended.",
      unknownEnvironment:
        "Lazurio does not know this Environment. Personal ones cannot do this yet.",
      notPermitted: "Lazurio does not let this account connect this computer to this Environment.",
      notMember: "Your account is not an active member of this Environment's Organization now.",
      environmentStateConflict: "The Environment is changing. Try again later.",
      rejected: "Lazurio refused the connection.",
      helperUnavailable: `Agent Desktop is not answering. Start ${APP_NAME} again.`,
      stopNotConfirmed: `Agent Desktop was ended. Turn it on after ${APP_NAME} starts again.`,
      agentDesktopPaired: "A pairing of the old Lazurio Agent Desktop is left on this computer.",
      agentDesktopCheckFailed: "Could not check for the old Lazurio Agent Desktop.",
      handOverRefused: "The Environment did not accept the permission to connect.",
      computerNotPermitted: "The Environment did not accept this computer.",
      badToken: "The Environment did not accept Lazurio's confirmation.",
      contractMismatch: `The Environment needs a newer ${APP_NAME}.`,
      alreadyAttached: "This computer still has another connection to the Environment.",
      upgradeRefused: "The Environment refused the connection.",
      invalidAttachUrl: "The Environment's address is not valid. Remove it and add it again.",
      other: "The Environment refused the connection.",
    },
    problemDetails: {
      signInFailed:
        "The sign-in in your browser did not finish, or Lazurio did not accept it. Turn the switch on again and sign in in your browser.",
      signedOut:
        "Lazurio no longer accepts this app's sign-in, for example because it expired or you signed out elsewhere. Turn the switch on again and sign in.",
      unknownEnvironment:
        "Personal Environments cannot be used with a computer yet. For another Environment, one of two holds: either it has not moved to the new sign-in to Environments yet, or this address belongs to no Environment. Leave the switch off and ask your Organization's Admin which one it is.",
      notPermitted:
        "Agent Desktop can be turned on only for an Environment that Lazurio holds as yours. For this Environment that is not so for your account: either it belongs to someone else, or it is not assigned to one person only, for example because it is a Team Environment or was released. The app cannot tell which. Ask your Organization's Admin. The Environment itself opens in the app as usual.",
      notMember:
        "Lazurio holds this Environment as yours, but your account is not an active member of its Organization right now, so the computer cannot connect. Your Organization's Admin manages membership.",
      environmentStateConflict:
        "The Environment cannot connect a computer right now, for example because it is changing or updating. Turn the switch on again later.",
      rejected:
        "Lazurio refused the connection for another reason. Turn the switch on again. If it keeps happening, sign out and sign in again.",
      helperUnavailable: `Agent Desktop's helper process did not take the connection. Quit ${APP_NAME} and start it again.`,
      stopNotConfirmed: `Agent Desktop did not confirm that it turned off, so ${APP_NAME} ended it with every connection. No agent is working on this computer now. To turn Agent Desktop on again, quit ${APP_NAME} and start it again.`,
      agentDesktopPaired:
        "The earlier utility Lazurio Agent Desktop keeps entries of io.lazurio.agent-desktop in the system's keystore, and while it does, the app connects to no Environment.",
      agentDesktopCheckFailed:
        "Could not check whether the old Lazurio Agent Desktop is paired on this computer (io.lazurio.agent-desktop entries in the keystore). On a Mac, unlock the Keychain and turn the switch on again.",
      handOverRefused:
        "The Environment's gateway did not accept the one-time permission to connect (HTTP 401), for example because it expired meanwhile. Turn the switch on again.",
      computerNotPermitted:
        "The Environment's gateway did not accept this computer (HTTP 403). The computer must be an approved device of your Organization, and the Environment must be assigned to you. Your Organization's Admin approves devices.",
      badToken:
        "The Environment did not accept the confirmation the gateway sent it from Lazurio. Turn the switch on again.",
      contractMismatch: `The Environment answers with another version of the connection than this app knows. Update ${APP_NAME} and turn the switch on again.`,
      alreadyAttached:
        "The Environment still serves an earlier connection from this computer, which ends by itself within a minute. Wait a minute and turn the switch on again.",
      upgradeRefused:
        "The Environment refused the connection with the code below. Turn the switch on again later. If it keeps happening, send the code to your Organization's Admin.",
      invalidAttachUrl:
        "This Environment's address is not one Agent Desktop connects to. Remove it and add it again from its Lazurio page.",
      other:
        "The Environment refused the connection with the code below. If it keeps happening, send the code to your Organization's Admin.",
    },
    permissions: {
      label: "macOS permissions",
      offerTitle: "Do you want an agent to be able to work on this Mac?",
      offerText:
        "Your Mac needs your permission for it, which takes a few minutes to set up. The agent may work only once you let it with the switch next to an Environment.",
      offerStart: "Set up",
      offerLater: "Not now",
      step: "Step {n} of 3",
      accessibilityTitle: "Control of the computer",
      accessibilityText:
        "Click Open System Settings. Under Accessibility, switch on Lazurio App and come back here.",
      screenTitle: "Screen recording",
      screenAskText:
        "Click Continue. Your Mac asks you: choose Open System Settings in its window.",
      continue: "Continue",
      screenQuestion: "In your Mac's window, choose Open System Settings.",
      screenAskedText:
        "Under Screen & System Audio Recording, switch on Lazurio App. Your Mac then offers Quit & Reopen: choose it, and the app opens again.",
      captureTitle: "Check",
      captureText:
        "Click Try it. Your Mac may ask whether “Lazurio App” may bypass the private window picker and access the screen and audio directly. If it asks, choose Allow in its window.",
      captureTry: "Try it",
      captureChecking: "Waiting for your answer in your Mac's window, for at most three minutes.",
      captureFailed:
        "That did not work. If you chose Open System Settings or closed your Mac's window, come back here, click Try it again, and choose Allow.",
      open: "Open System Settings",
      noQuestion: "Your Mac's window did not show?",
      choseLater: "Chose Later?",
      restart: `Reopen ${APP_NAME}`,
      doneTitle: "Done",
      doneText:
        "An agent can now work on this Mac once you let it with the switch next to an Environment, which you add here from its Lazurio open in the main window. Stop it any time with Stop.",
      done: "Done",
      help: "Not working?",
      administrator:
        "Your Mac asks for an administrator's name and password, and you do not have them? Ask whoever manages your Mac: they can switch on Lazurio App in System Settings for you.",
      missingRow:
        "Lazurio App is not in the list? Click + below the list and choose Lazurio App in the Applications folder.",
      otherBuild:
        "Lazurio App is switched on in the list, and it still does not work? Your Mac most likely keeps the permission for an earlier version of the app. Select Lazurio App, remove it with −, and add it again with +.",
    },
  },
  tray: {
    open: `Open ${APP_NAME}`,
    status: "App status",
    checkUpdates: "Check for updates…",
    restartToUpdate: "Restart and update to {version}",
    agentDesktop: "Agent Desktop…",
    stopAgent: "Stop the agent",
    workingTooltip: `${APP_NAME}: an agent is working on this computer`,
    working: "An agent is working",
    quit: `Quit ${APP_NAME}`,
    hiddenNotice: `${APP_NAME} keeps running in the notification area. An Agent Desktop that is on stays connected. Quit it from its icon in the notification area.`,
  },
  status: {
    title: "App status",
    hide: "Hide",
    close: "Close",
    copy: "Copy status",
    copied: "The status is copied. Paste it into a message.",
    copyFailed: "The status could not be copied.",
    details: "Technical details",
  },
  browser: {
    failed:
      "The browser could not be opened. Copy the address and open it in your browser yourself.",
    copy: "Copy address",
    close: "Close",
  },
  contextMenu: {
    cut: "Cut",
    copy: "Copy",
    paste: "Paste",
    selectAll: "Select all",
    copyLink: "Copy link address",
    openInBrowser: "Open in browser",
  },
  tabs: {
    strip: "Tabs",
    back: "Back",
    forward: "Forward",
    reload: "Reload",
    newTab: "New tab",
    close: "Close tab {title}",
    download: {
      saving: "Downloading to {folder}: {name}",
      saved: "Downloaded to {folder}: {name}",
      failed: "Could not download: {name}",
      show: "Show in folder",
    },
    noPage: "No page open",
    microphone: {
      icon: "Microphone denied",
      title: "Microphone",
      text: "Lazurio App denied microphone access to this page.",
    },
    label: {
      help: "Help",
      agent: "Agent working",
      stop: "Stop",
      stopAgent: "Stop the agent",
      stopFailed: "Not stopped",
      notSignedIn: "Networks not connected",
      signingIn: "Signing in in your browser",
      signInFailed: "The sign-in did not finish",
      reading: "Reading networks",
      notRead: "Networks not read",
      skipped: "Some networks missing",
      empty: "No network",
      notSetUp: "No network set up",
      version: "Lazurio App {version}",
      install: "Update",
    },
    bubble: {
      title: "Status",
      close: "Close",
      ok: "All is well",
      appStatus: "App status",
      agentTitle: "Agent working",
      agentText: "An agent from the Environment {label} is controlling this computer.",
      networkTitle: "Organizations' networks",
      networkSignIn:
        "The app does not know your Organizations' networks yet. It finds them once it signs in to your Lazurio account. On Lazurio's page you sign in separately.",
      whatToDo: "What to do",
      updateTitle: "Update",
      updateAdministrator:
        "Lazurio App {version} is waiting to install: on this Mac an administrator has to allow it.",
      updateFailed: "Lazurio App {version} did not install.",
      updateReady: "Lazurio App {version} installs when you quit the app.",
      updateReadyAtStart: `Lazurio App {version} installs the next time ${APP_NAME} starts.`,
    },
    apps: {
      apps: "Apps",
      settings: "Settings",
      chat: "Chat",
      automations: "Automations",
      overview: "Organization overview",
      "sign-in": "Sign-in",
      new: "New tab",
      lazurio: "Lazurio",
    },
  },
  menu: {
    edit: "Edit",
    undo: "Undo",
    redo: "Redo",
    cut: "Cut",
    copy: "Copy",
    paste: "Paste",
    selectAll: "Select all",
    view: "View",
    status: "App status",
    agentDesktop: "Agent Desktop…",
    nativeChat: "Chat…",
    rightPanel: "Right panel",
    back: "Back",
    forward: "Forward",
    reload: "Reload page",
    newTab: "New tab",
    closeTab: "Close tab",
    nextTab: "Next tab",
    previousTab: "Previous tab",
    moveTabLeft: "Move tab left",
    moveTabRight: "Move tab right",
    help: "Help",
    about: `About ${APP_NAME}`,
    aboutDetail: "Version {version}. View → App status ({statusKey}) shows the app's status.",
    aboutNightly: "Nightly (preview) build.",
    checkUpdates: "Check for updates…",
    restartToUpdate: "Restart and update to {version}",
    quit: `Quit ${APP_NAME}`,
  },
  nativeChat: {
    title: "Chat",
    subtitle: "Choose an Environment to connect in Chat.",
    refresh: "Refresh status",
    unavailableTitle: "Chat is not available in this window",
    unavailableLead:
      "This window is not connected to Chat right now. Reopen Chat from the View menu.",
    availableHeading: "Available Environments",
    connectedHeading: "Connections",
    noEnvironmentsTitle: "No Environments available yet",
    noEnvironmentsLead:
      "Open your Environment in the main Lazurio window. It will then appear here to connect.",
    connectButton: "Connect",
    reconnectButton: "Reconnect",
    connectingButton: "Connecting…",
    disconnectButton: "Disconnect",
    removeButton: "Remove",
    threadsLabel: "Threads",
    threadsEmpty: "No threads in this Environment yet.",
    threadsLoadFailed:
      "Could not load the thread list right now. The app will try again automatically or you can refresh status manually.",
    threadsSnapshotTruncated:
      "The overview is too large, so only some threads loaded. If you cannot find a thread by its title, try searching for text from its messages.",
    loadOlderThreadsButton: "Load older threads",
    loadOlderThreadsWithCount: "Load older threads ({count} remaining)",
    olderThreadsLoadFailed: "Could not load older threads right now. Please try again.",
    searchThreadsLabel: "Search threads",
    searchThreadsPlaceholder: "Enter at least 2 characters…",
    searchThreadsButton: "Search",
    clearSearchButton: "Clear search",
    searchThreadsTooShort: "Enter at least 2 characters to search.",
    searchThreadsEmpty: "No threads match this search.",
    searchThreadsFailed: "Thread search failed right now. Please try again.",
    untitledThread: "Untitled thread",
    messageLabelSelected: "Message to thread {thread}",
    messageLabelNoThread: "Message (select a thread above)",
    messagePlaceholder: "Write a message…",
    sendButton: "Send message",
    threadCountOne: "{count} thread",
    threadCountFew: "{count} threads",
    threadCountOther: "{count} threads",
    phaseLabels: {
      idle: "Disconnected",
      pairing: "Connecting…",
      connected: "Connected",
      "re-pairing": "Renewing session…",
      outage: "Temporary outage",
      "needs-sign-in": "Sign-in required",
      refused: "Access refused",
    },
    pairingHint: "Connecting to the Environment over the Organization's network.",
    rePairingHint: "Renewing the session in the background. Unsent messages are preserved.",
    outageHint: "Connection failed (attempt {attempt}). Retrying in {seconds} s.",
    needsSignInScope:
      "Your current sign-in does not yet include Chat access. Sign in again in Lazurio App.",
    needsSignInSignedOut:
      "You are not signed in to Lazurio. Sign in from the main Lazurio App window.",
    refusedReasons: {
      unauthorized: "The Environment rejected the sign-in (401).",
      forbidden: "Access to this Environment was refused (403). Contact your Organization's Admin.",
      conflict: "The Environment cannot accept a connection right now (409).",
      "lease-revoked": "Access to this Environment was revoked and the connection closed.",
    },
    credentialsClearedHint: "Saved sign-in credentials for this Environment were cleared.",
    wipeFailedWarning:
      "Saved sign-in credentials cannot be managed or safely removed on this computer right now. The app will try again automatically, at the next start and on the next connection attempt. If this warning stays, contact your Organization's Admin.",
    actionErrorPrefix: "Action failed",
    actionErrors: {
      outage: "Could not reach the Environment. Please try again.",
      refused: "The Environment refused the connection.",
      unknownEnvironment:
        "This Environment is not available in the list right now. Refresh and try again.",
      notConnected: "The Environment is not connected right now.",
      unexpected: "Could not complete the action. Please try again.",
    },
  },
};

export const messages = { cs, en } as const;

export type Locale = keyof typeof messages;

export const localeOf = (language: string): Locale =>
  language.toLowerCase().startsWith("cs") ? "cs" : "en";
