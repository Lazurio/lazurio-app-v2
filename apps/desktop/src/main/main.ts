// @effect-diagnostics-next-line nodeBuiltinImport:off - Synchronous startup identity and E2E start gate.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Synchronous startup profile paths before Electron ready.
import * as NodePath from "node:path";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@lazurio/app-shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Electron from "electron";

import { stripLabelOf, workingAgent } from "../shared/agentBar.ts";
import { APP_NAME } from "../shared/appName.ts";
import { namedEnvironment } from "../shared/environmentName.ts";
import {
  SHOW_UPDATES_CHANNEL,
  STATUS_CHANGED_CHANNEL,
  type AppStatus,
  type DeviceSwitchProblem,
  type DeviceStatus,
  type PageOutcome,
} from "../shared/bridge.ts";
import type { NetworksProblem } from "../shared/networkBar.ts";
import { networkHelpOf } from "../ui/networkSentences.ts";
import { statusText } from "../shared/statusText.ts";
import { localeOf, messages } from "../ui/messages.ts";

import * as AppIdentity from "./AppIdentity.ts";
import * as AuthClient from "./AuthClient.ts";
import * as BrowserOpen from "./BrowserOpen.ts";
import { DeviceActivity } from "./DeviceActivity.ts";
import * as DeviceEnvironments from "./DeviceEnvironments.ts";
import * as ChildProcessGone from "./ChildProcessGone.ts";
import * as DeviceIpc from "./DeviceIpc.ts";
import * as DevicePanel from "./DevicePanel.ts";
import * as DeviceService from "./DeviceService.ts";
import * as DeviceSwitches from "./DeviceSwitches.ts";
import { observeDeviceWait } from "./E2eDeviceWait.ts";
import { waitForStartGate } from "./E2eStartGate.ts";
import * as ElectronUpdater from "./ElectronUpdater.ts";
import * as EnvironmentFrame from "./EnvironmentFrame.ts";
import * as EnvironmentShortcut from "./EnvironmentShortcut.ts";
import * as EnvironmentSwitcher from "./EnvironmentSwitcher.ts";
import * as Hardening from "./Hardening.ts";
import * as ShellBridge from "./ShellBridge.ts";
import { withAppToken } from "./UserAgent.ts";
import * as KeystoreCheck from "./KeystoreCheck.ts";
import * as Helpers from "./Helpers.ts";
import * as AppMenu from "./AppMenu.ts";
import * as Lifecycle from "./Lifecycle.ts";
import * as QuietInstall from "./QuietInstall.ts";
import * as StartInstall from "./StartInstall.ts";
import * as LocalScheme from "./LocalScheme.ts";
import * as LogFile from "./LogFile.ts";
import * as MacPermissions from "./MacPermissions.ts";
import * as ChatAccountLifecycle from "./ChatAccountLifecycle.ts";
import * as ChatCatalogSession from "./ChatCatalogSession.ts";
import * as NativeChatCatalog from "./NativeChatCatalog.ts";
import * as NativeChatRelay from "./NativeChatRelay.ts";
import * as NativeChatSession from "./NativeChatSession.ts";
import * as NativeChatTransport from "./NativeChatTransport.ts";
import * as NativeChatView from "./NativeChatView.ts";
import { environmentOriginOf } from "./Navigation.ts";
import * as NetworkDirectory from "./NetworkDirectory.ts";
import * as PanelSessions from "./PanelSessions.ts";
import * as NodeKeys from "./NodeKeys.ts";
import * as RemotePageWatch from "./RemotePageWatch.ts";
import * as RemoteUrl from "./RemoteUrl.ts";
import * as ShellNames from "./ShellNames.ts";
import * as SignInAddress from "./SignInAddress.ts";
import * as RestartGate from "./RestartGate.ts";
import * as SignedOutNetworks from "./SignedOutNetworks.ts";
import * as SignInIpc from "./SignInIpc.ts";
import * as Tailnet from "./Tailnet.ts";
import * as ReleaseFeed from "./ReleaseFeed.ts";
import * as SettingWatch from "./SettingWatch.ts";
import * as TailnetDirectory from "./TailnetDirectory.ts";
import * as TailnetPolicy from "./TailnetPolicy.ts";
import * as Tray from "./Tray.ts";
import * as UnifiedWindow from "./UnifiedWindow.ts";
import * as Updates from "./Updates.ts";
import * as UpdatesIpc from "./UpdatesIpc.ts";
import * as WindowIpc from "./WindowIpc.ts";
import * as WindowsSession from "./WindowsSession.ts";
import * as MacLoginItem from "./MacLoginItem.ts";

// Lazurio App GEN4 (decision 0248): the main process. It serves the app's own windows, guards
// every web contents, starts the helper processes and opens the main window.

LocalScheme.registerPrivilegesSync();
Electron.app.enableSandbox();

const readAppPackageJsonSync = (appPath: string): string => {
  try {
    return NodeFS.readFileSync(NodePath.join(appPath, "package.json"), "utf8");
  } catch {
    return "";
  }
};

// Resolve packaged app identity synchronously before Electron's ready event or any lock.
const startup = AppIdentity.applyStartupIdentity({
  appPath: Electron.app.getAppPath(),
  appDataPath: Electron.app.getPath("appData"),
  packaged: Electron.app.isPackaged,
  platform: HostProcess.Platform.defaultValue(),
  readPackageJson: readAppPackageJsonSync,
  joinPath: NodePath.join,
  setPath: (name, value) => Electron.app.setPath(name, value),
  writeError: (message) => {
    process.stderr.write(message);
  },
  exit: (code) => Electron.app.exit(code),
});

const decodeChatBundleLock = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      inlineScriptHashes: Schema.Array(
        Schema.String.check(Schema.isPattern(/^sha256-[A-Za-z0-9+/]+={0,2}$/u)),
      ).check(Schema.isMinLength(1)),
    }),
  ),
);

// The app's sign-in opens in the system's browser (AuthClient, RFC 8252).
// The app's sign-in keeps waiting when the browser does not open; the person copies the address.
const openInSystemBrowserFor = (title: string) =>
  BrowserOpen.openOrOffer(
    (address) => Electron.shell.openExternal(address),
    (url) => Hardening.browserFailed(url, title),
  );
const openInSystemBrowser = openInSystemBrowserFor(APP_NAME);

// The notice of the first hidden window, as the system shows it.
const systemNoticeFor = (title: string) => (body: string) =>
  Effect.sync(() => {
    if (Electron.Notification.isSupported()) {
      new Electron.Notification({ title, body }).show();
    }
  });
const systemNotice = systemNoticeFor(APP_NAME);

// End-to-end tests only, and never in a packaged app: a remote page to load, and an observer
// that records instead of opening the system's browser.
// The tests' Environment records for Native Chat, which testHooks reads behind its gate.
const decodeTestRecords = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);

const testHooks = Effect.gen(function* () {
  const enabled =
    !Electron.app.isPackaged &&
    (yield* Config.Boolean("LAZURIO_APP_E2E").pipe(Config.withDefault(false)));
  if (!enabled) {
    return {
      observer: Hardening.electronObserver,
      remoteUrl: Option.none<string>(),
      tailnetHelper: Option.none<Helpers.HelperBinary>(),
      deviceHelper: Option.none<Helpers.HelperBinary>(),
      authIssuer: Option.none<string>(),
      revocationWithin: Option.none<number>(),
      navigationStallAfter: Option.none<number>(),
      openBrowser: openInSystemBrowser,
      helperStarted: (_name: string, _pid: number) => {},
      fixtures: false,
      notice: systemNotice,
      secondInstance: () => {},
      trayMenu: (_menu: Electron.Menu) => {},
      trayIcon: (_image: Electron.NativeImage) => {},
      startGate: Effect.void,
      quitHeld: () => {},
      macPermissions: Option.none<MacPermissions.PermissionSystem>(),
      downloads: Option.none<string>(),
      revealFile: undefined,
      nativeChatEnvironments: [] as ReadonlyArray<unknown>,
      // The app's own restart (restartOnce); a test reads a line instead of a new process.
      restartApp: (args: ReadonlyArray<string>) => restartOnce(args),
      signInOffered: undefined as ((address: string) => void) | undefined,
      // How the program's end began, for a test's order of events; nothing in the app.
      programEnds: (_how: string) => {},
      // Each step of a quit, so a test that waits on one says which; nothing in the app.
      quitStep: (_step: string) => {},
    };
  }
  // A launch may keep its data apart from the development profile, before the app is ready.
  const userData = yield* Config.option(Config.String("LAZURIO_APP_E2E_USER_DATA"));
  if (Option.isSome(userData)) {
    Electron.app.setPath("userData", userData.value);
    Electron.app.setPath("sessionData", userData.value);
  }
  const remoteUrl = yield* Config.option(Config.String("LAZURIO_APP_E2E_REMOTE_URL"));
  const nativeChatEnvironmentsRaw = yield* Config.option(
    Config.String("LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS"),
  );
  // The tests' Environment records, as Auth's read would answer them (a JSON array).
  const nativeChatEnvironments = Option.match(nativeChatEnvironmentsRaw, {
    onNone: () => [] as ReadonlyArray<unknown>,
    onSome: (value) =>
      Option.getOrElse(decodeTestRecords(value), () => [] as ReadonlyArray<unknown>),
  });
  // A folder a download goes into without the Save dialog, which a test cannot click.
  const downloads = yield* Config.option(Config.String("LAZURIO_APP_E2E_DOWNLOADS"));
  // A tailnet helper of the tests (e2e/fake-tailnet-helper.ts), run by the given Node.
  const fakeHelper = yield* Config.option(Config.String("LAZURIO_APP_E2E_TAILNET_HELPER"));
  const fakeNode = yield* Config.option(Config.String("LAZURIO_APP_E2E_NODE"));
  const tailnetHelper =
    Option.isSome(fakeHelper) && Option.isSome(fakeNode)
      ? Option.some<Helpers.HelperBinary>({
          name: "lazurio-tailnet",
          path: fakeNode.value,
          args: [fakeHelper.value],
        })
      : Option.none<Helpers.HelperBinary>();
  // A Device helper of the tests (src/main/fake-device-helper.ts, contract v3), and a Lazurio Auth
  // of the tests on the loopback for the app's sign-in and hand-overs.
  const fakeDeviceHelper = yield* Config.option(Config.String("LAZURIO_APP_E2E_DEVICE_HELPER"));
  const deviceHelper =
    Option.isSome(fakeDeviceHelper) && Option.isSome(fakeNode)
      ? Option.some<Helpers.HelperBinary>({
          name: "lazurio-device",
          path: fakeNode.value,
          args: [fakeDeviceHelper.value, "v3"],
        })
      : Option.none<Helpers.HelperBinary>();
  const authIssuer = yield* Config.option(Config.String("LAZURIO_APP_E2E_AUTH_ISSUER"));
  const observeWait =
    Option.isSome(authIssuer) && process.argv.includes("--lazurio-e2e-device-wait-loop")
      ? observeDeviceWait()
      : undefined;
  // A test that holds Lazurio Auth's answer for a while lets the sign-out wait longer than 5 s.
  const revocationWithin = yield* Config.option(
    Config.Number("LAZURIO_APP_E2E_REVOCATION_WITHIN_MS"),
  );
  // A test that stalls a remote server uses a shorter wait before the slow-navigation cover shows.
  const navigationStallAfter = yield* Config.option(Config.Number("LAZURIO_APP_E2E_STALL_MS"));
  const observer: Hardening.NavigationObserver = {
    openExternally: (url) => {
      process.stdout.write(`lazurio-app-e2e system-browser ${url}\n`);
    },
    refused: (url, frame) => {
      process.stdout.write(`lazurio-app-e2e refused ${frame} ${url}\n`);
    },
  };
  // A test ends a helper by the PID the app started, never by its name. It reads the PIDs from
  // the main process (Playwright's evaluate), because the app starts its helpers before a test
  // can listen to its output.
  const helperPids: Record<string, number> = {};
  Reflect.set(globalThis, "lazurioAppE2eHelperPids", helperPids);
  const helperStarted = (name: string, pid: number) => {
    process.stdout.write(`lazurio-app-e2e helper ${name} ${pid}\n`);
    helperPids[name] = pid;
  };
  const openBrowser = (address: string) => Effect.sync(() => observer.openExternally(address));
  // The notice, a second start and the tray's menu, where a test can see and use them. A notice of
  // the start may come before the test listens to the output, so it is kept in the process too.
  const notices: Array<string> = [];
  Reflect.set(globalThis, "lazurioAppE2eNotices", notices);
  const notice = (body: string) =>
    Effect.sync(() => {
      notices.push(body);
      process.stdout.write(`lazurio-app-e2e notice ${body}\n`);
    });
  const secondInstance = () => {
    process.stdout.write("lazurio-app-e2e second-instance\n");
  };
  const revealFile = (file: string) => {
    process.stdout.write(`lazurio-app-e2e reveal ${file.split(/[\\/]/u).at(-1) ?? ""}\n`);
  };
  const trayMenu = (menu: Electron.Menu) => {
    Reflect.set(globalThis, "lazurioAppE2eTrayMenu", menu);
  };
  const trayIcon = (image: Electron.NativeImage) => {
    Reflect.set(globalThis, "lazurioAppE2eTrayIcon", image);
  };
  // The start waits here, right before its own quit is ready, until the gate's file exists, so a
  // test can quit the app while it starts.
  const gate = yield* Config.option(Config.String("LAZURIO_APP_E2E_START_GATE"));
  const gateDirectory = (yield* Path.Path).dirname(Option.getOrElse(gate, () => ""));
  const startGate = Option.match(gate, {
    onNone: () => Effect.void,
    onSome: (file) =>
      waitForStartGate(
        (changed) => NodeFS.watch(gateDirectory, changed),
        () => NodeFS.existsSync(file),
        (step) => process.stdout.write(`lazurio-app-e2e ${step}\n`),
      ),
  });
  const quitHeld = () => {
    process.stdout.write("lazurio-app-e2e quit-held\n");
  };
  // A Mac's permissions for Agent Desktop, as "accessibility:denied,screen:granted": the app acts
  // as on a Mac for them alone. A test allows one by changing lazurioAppE2eMacPermissions; asking
  // macOS, opening a pane and the restart are written out instead.
  const simulated = yield* Config.option(Config.String("LAZURIO_APP_E2E_MAC_PERMISSIONS"));
  let macPermissions = Option.none<MacPermissions.PermissionSystem>();
  if (Option.isSome(simulated)) {
    const allowed = { accessibility: false, screen: false };
    for (const pair of simulated.value.split(",")) {
      const [kind, answer] = pair.split(":");
      if (kind !== "accessibility" && kind !== "screen") {
        return yield* Effect.die(`LAZURIO_APP_E2E_MAC_PERMISSIONS: no permission ${kind}`);
      }
      allowed[kind] = answer === "granted";
    }
    Reflect.set(globalThis, "lazurioAppE2eMacPermissions", allowed);
    macPermissions = Option.some<MacPermissions.PermissionSystem>({
      read: Effect.sync(() => ({ ...allowed })),
      enlist: (kind) =>
        Effect.sync(() => {
          process.stdout.write(`lazurio-app-e2e enlist ${kind}\n`);
        }),
      openPane: (address) => Effect.sync(() => observer.openExternally(address)),
      restart: Effect.sync(() => {
        process.stdout.write("lazurio-app-e2e restart\n");
      }),
      // A test answers macOS's question by setting lazurioAppE2eCapture to true or false.
      captureOnce: Effect.sync(() => {
        process.stdout.write("lazurio-app-e2e capture\n");
        return Reflect.get(globalThis, "lazurioAppE2eCapture") !== false;
      }),
    });
  }
  const writeStep = (step: string) =>
    NodeFS.appendFileSync(`${Electron.app.getPath("userData")}/e2e-restarts`, `quit ${step}\n`);
  // A quit's steps in the output and, since a quit may cut the output off, in the file too.
  const quitStep = (step: string) => {
    try {
      writeStep(step);
      process.stdout.write(`lazurio-app-e2e quit ${step}\n`);
    } finally {
      // A missing terminal step must still cancel the independent callback.
      observeWait?.(step);
    }
  };
  return {
    macPermissions,
    downloads,
    revealFile,
    notice,
    secondInstance,
    trayMenu,
    trayIcon,
    startGate,
    quitHeld,
    observer,
    remoteUrl,
    tailnetHelper,
    deviceHelper,
    authIssuer,
    revocationWithin,
    navigationStallAfter,
    openBrowser,
    helperStarted,
    nativeChatEnvironments,
    // The program's end in the same file as the restarts, so their order shows.
    programEnds: (how: string) =>
      NodeFS.appendFileSync(`${Electron.app.getPath("userData")}/e2e-restarts`, `ends ${how}\n`),
    quitStep:
      observeWait !== undefined && Option.isSome(userData)
        ? Object.assign(quitStep, { waitStep: writeStep })
        : quitStep,
    // The real quit of a restart, without the new process a test cannot follow.
    restartApp: (args: ReadonlyArray<string>) =>
      restartGate.request(args, (merged) =>
        Effect.sync(() => {
          // A line in a file as well: a quit may cut off the output, never a synchronous write.
          NodeFS.appendFileSync(
            `${Electron.app.getPath("userData")}/e2e-restarts`,
            merged.includes(SIGN_OUT_UNREVOKED_ARG)
              ? `restart ${SIGN_OUT_UNREVOKED_ARG}\n`
              : "restart\n",
          );
          process.stdout.write("lazurio-app-e2e restart app\n");
          Electron.app.quit();
        }),
      ),
    // A sign-in for a browser elsewhere: the test reads its address, no browser opens.
    signInOffered: (address: string) => {
      process.stdout.write(`lazurio-app-e2e sign-in-offered ${address}\n`);
    },
    // Agent Desktop's sample states for its screenshots (AgentDesktopFixtures).
    fixtures: true,
  };
});

// The person's last complete network directory from Lazurio Auth (NetworkDirectory).
const savedDirectoryPath = () =>
  Effect.map(Path.Path, (path) =>
    path.join(Electron.app.getPath("userData"), "network-directory.json"),
  );

type TailnetSource = AppStatus["tailnetSource"];

// The person's saved directory from Lazurio Auth, else the directory built into the app where
// TailnetDirectory.builtInAllowed lets it (a nightly only).
const personalDirectory = Effect.fn("main.personalDirectory")(function* () {
  const path = yield* Path.Path;
  const saved = yield* NetworkDirectory.readSaved(yield* savedDirectoryPath());
  if (Option.isSome(saved)) {
    const directory = yield* TailnetDirectory.fromText(saved.value, NodeOS.hostname()).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("the saved network directory does not decode", error),
      ),
      Effect.option,
    );
    // The person's list replaces the built-in one whole, also when it names no network.
    if (Option.isSome(directory)) {
      return {
        source: "lazurio-auth" as TailnetSource,
        text: Option.none<string>(),
        directory: directory.value,
        directoryText: Option.some(saved.value),
      };
    }
  }
  const builtInFile = path.join(process.resourcesPath, "tailnets", "directory.json");
  const directory = TailnetDirectory.builtInAllowed(Electron.app.getVersion())
    ? yield* TailnetDirectory.fromFile(builtInFile, NodeOS.hostname())
    : TailnetDirectory.NO_TAILNETS;
  return {
    source: "built-in" as TailnetSource,
    text: Option.none<string>(),
    directory,
    directoryText: Option.none<string>(),
  };
});

// The tailnets a packaged app joins (ADR 0008): on Windows and a Mac IT's policy or the person's
// setting, else the person's directory from Lazurio Auth after a sign-in (task 644), else the
// built-in directory. Development may set them as JSON in LAZURIO_APP_DEV_TAILNETS.
const packagedDirectory = Effect.fn("main.packagedDirectory")(function* (
  macUserDefaultsDomain: string,
) {
  const platform = yield* HostProcess.Platform;
  const personal = personalDirectory();
  // On a Mac, the managed preference and the person's defaults (TailnetPolicy.readMac).
  if (platform === "darwin") {
    const chosen = yield* TailnetPolicy.directoryOr(
      readMacSetting(macUserDefaultsDomain),
      personal,
      NodeOS.hostname(),
    );
    return { directoryText: Option.none<string>(), ...chosen };
  }
  if (platform !== "win32") return yield* personal;
  // The packaged tailnet helper reads the policy and the person's setting through the registry's
  // API; the setting counts only where the helper confirms there is no policy (TailnetPolicy).
  const chosen = yield* TailnetPolicy.directoryOr(readWindowsSetting, personal, NodeOS.hostname());
  return { directoryText: Option.none<string>(), ...chosen };
});

// The policy or the person's setting, read by the packaged tailnet helper on Windows.
const readWindowsSetting = (source: TailnetPolicy.PolicySource) =>
  Effect.flatMap(Path.Path, (path) =>
    TailnetPolicy.readWindows(
      path.join(process.resourcesPath, "helpers", "lazurio-tailnet.exe"),
      source,
    ),
  );

// The policy or the person's setting on a Mac, read by the system's own programs.
const readMacSetting = (macUserDefaultsDomain: string) => (source: TailnetPolicy.PolicySource) =>
  TailnetPolicy.readMac(
    TailnetPolicy.macSystem,
    NodeOS.userInfo().username,
    source,
    macUserDefaultsDomain,
  );

// The setting as SettingWatch reads it again on this system.
const settingNowOn = Effect.fn("settingNowOn")(function* (
  platform: string,
  macUserDefaultsDomain: string,
) {
  return platform === "darwin"
    ? yield* TailnetPolicy.settingNow(readMacSetting(macUserDefaultsDomain), NodeOS.hostname())
    : yield* TailnetPolicy.settingNow(readWindowsSetting, NodeOS.hostname());
});

// The tailnets to join, and whether the Organization's network is missing: a stable build with
// neither IT's policy nor the person's setting, which joins nothing and says so.
const tailnetsToJoin = Effect.fn("main.tailnetsToJoin")(function* (macUserDefaultsDomain: string) {
  if (Electron.app.isPackaged) {
    const { source, text, directory, directoryText } =
      yield* packagedDirectory(macUserDefaultsDomain);
    for (const refused of directory.refused) {
      yield* Effect.logWarning("tailnet refused", { source, ...refused });
    }
    yield* Effect.logInfo("tailnets", {
      source,
      tailnets: directory.tailnets.map((tailnet) => tailnet.tailnet),
    });
    const platform = yield* HostProcess.Platform;
    return {
      source,
      tailnets: directory.tailnets,
      networkMissing: TailnetDirectory.networkMissing(source, directory.tailnets.length),
      // On Windows and a Mac the setting is read again while the app runs (SettingWatch, #81).
      setting:
        platform === "win32" || platform === "darwin"
          ? Option.some(text)
          : Option.none<Option.Option<string>>(),
      directoryText,
    };
  }
  const setting = yield* Config.option(Config.String("LAZURIO_APP_DEV_TAILNETS"));
  // End-to-end tests only (testHooks): a build with only the built-in list, no network of its own.
  const networkMissing = yield* Config.Boolean("LAZURIO_APP_E2E_NETWORK_MISSING").pipe(
    Config.withDefault(false),
  );
  return {
    source: (networkMissing ? "built-in" : "development") as TailnetSource,
    tailnets: Option.isSome(setting) ? yield* Tailnet.decodeTailnets(setting.value) : [],
    networkMissing,
    setting: Option.none<Option.Option<string>>(),
    directoryText: Option.none<string>(),
  };
});

// The page of the web Lazurio the main window shows (RemoteUrl). Development may set one, for trying
// a sign-in or a page by hand; a packaged app takes no setting.
const remoteUrlOf = Effect.fn("main.remoteUrlOf")(function* (testUrl: Option.Option<string>) {
  const choice = RemoteUrl.choose({
    packaged: Electron.app.isPackaged,
    test: testUrl,
    development: yield* Config.option(Config.String("LAZURIO_APP_DEV_REMOTE_URL")),
  });
  if (choice.developmentRefused) {
    yield* Effect.logWarning("LAZURIO_APP_DEV_REMOTE_URL is no address of Lazurio over HTTPS");
  }
  return choice.remoteUrl;
});

const helperBinaries = Effect.fn("main.helperBinaries")(function* (
  testTailnetHelper: Option.Option<Helpers.HelperBinary>,
  testDeviceHelper: Option.Option<Helpers.HelperBinary>,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const executable = (name: string) => (platform === "win32" ? `${name}.exe` : name);
  if (Electron.app.isPackaged) {
    const directory = path.join(process.resourcesPath, "helpers");
    return [
      { name: "lazurio-tailnet", path: path.join(directory, executable("lazurio-tailnet")) },
      { name: "lazurio-device", path: path.join(directory, executable("lazurio-device")) },
    ];
  }
  const repository = path.resolve(Electron.app.getAppPath(), "..", "..");
  return [
    Option.getOrElse(testTailnetHelper, () => ({
      name: "lazurio-tailnet",
      path: path.join(repository, "helpers", "tailnet", "bin", executable("lazurio-tailnet")),
    })),
    Option.getOrElse(testDeviceHelper, () => ({
      name: "lazurio-device",
      path: path.join(
        repository,
        "helpers",
        "device",
        "target",
        "debug",
        executable("lazurio-device"),
      ),
    })),
  ];
});

// The system's keystore for the tailnet nodes' state keys (NodeKeys, ADR 0003). A development
// build on Linux without a keyring seals with Chromium's fixed password, which NodeKeys accepts
// only from a development build; a packaged app never asks for it.
const keystoreOn = (platform: string, development: boolean): NodeKeys.Keystore => {
  if (development && platform === "linux") Electron.safeStorage.setUsePlainTextEncryption(true);
  return {
    available: () => Electron.safeStorage.isEncryptionAvailable(),
    backend: () =>
      platform === "linux" ? Electron.safeStorage.getSelectedStorageBackend() : undefined,
    seal: (text) => Electron.safeStorage.encryptString(text),
    open: (sealed) => Electron.safeStorage.decryptString(Buffer.from(sealed)),
  };
};

// One restart for the whole run: the network setting (SettingWatch) and Agent Desktop's Screen
// Recording both start the app again, and a second request while one runs does nothing.
let restartRequested = false;
// Every restart waits while a sign-out runs (RestartGate).
const restartGate = RestartGate.make();
const restartOnce = (args: ReadonlyArray<string>) =>
  restartGate.request(args, (merged) =>
    Effect.sync(() => {
      if (restartRequested) return;
      restartRequested = true;
      Electron.app.relaunch({ args: [...merged] });
      Electron.app.quit();
    }),
  );
// The start after a sign-out whose token Lazurio Auth did not revoke and the app could not keep
// says so again: the restart that stops the networks would otherwise lose the warning.
const SIGN_OUT_UNREVOKED_ARG = "--sign-out-unrevoked";
const argsWithoutHidden = () =>
  process.argv.slice(1).filter((arg) => arg !== "--hidden" && arg !== SIGN_OUT_UNREVOKED_ARG);

// Whether the first start on a Mac offers the guide through macOS's permissions; with false the
// window shows the steps only after a click on a switch, as before 0.1.9.
const PERMISSION_GUIDE_AT_FIRST_START = true;

// macOS's answers about Agent Desktop's permissions (MacPermissions.ts); only a Mac asks them.
const electronPermissions: MacPermissions.PermissionSystem = {
  // Reading prompts for nothing: isTrustedAccessibilityClient(false), and Screen Recording's status
  // as macOS keeps it for this process (CGPreflightScreenCaptureAccess), so a newly allowed one
  // reads as missing until the app starts again.
  read: Effect.sync(() => ({
    accessibility: Electron.systemPreferences.isTrustedAccessibilityClient(false),
    screen: Electron.systemPreferences.getMediaAccessStatus("screen") === "granted",
  })),
  enlist: (kind) =>
    kind === "accessibility"
      ? // Reading without a prompt lists the app under Accessibility (lazurio-dev, macOS 26.6.2,
        // 2026-11-29), so the window's own button leads to the pane with no question in between.
        Effect.sync(() => {
          Electron.systemPreferences.isTrustedAccessibilityClient(false);
        })
      : // Only while Screen Recording is not allowed: getSources then asks macOS first
        // (CGRequestScreenCaptureAccess), which lists the app and prompts, and fails before any
        // capturer exists, so nothing is captured. No thumbnails were asked for either way, and the
        // answer is dropped.
        Effect.suspend(() =>
          Electron.systemPreferences.getMediaAccessStatus("screen") === "granted"
            ? Effect.void
            : Effect.promise(() =>
                Electron.desktopCapturer
                  .getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
                  .then(
                    () => undefined,
                    () => undefined,
                  ),
              ).pipe(Effect.timeoutOption("5 seconds"), Effect.asVoid),
        ),
  openPane: (address) =>
    Effect.tryPromise({
      try: () => Electron.shell.openExternal(address),
      catch: () => new MacPermissions.MacPermissionsError({ problem: "not-opened" }),
    }),
  captureOnce: MacPermissions.screenCaptureOnce.pipe(Effect.provide(NodeServices.layer)),
  // The same end as Quit in the tray: the helpers stop and every switch is off after the start,
  // which opens the Agent Desktop window again.
  restart: Effect.suspend(() => {
    const args = argsWithoutHidden();
    return restartOnce(
      args.includes("--show-agent-desktop") ? args : [...args, "--show-agent-desktop"],
    );
  }),
};

// Why this system cannot update the app by itself (docs/adr/0005, point 7). Squirrel.Mac installs
// only an app signed with a Developer ID; macOS Beta updates stay unconditionally inactive in K1
// without an approved private source. On Linux, only an AppImage updates itself via APPIMAGE.
const selfUpdateBoundaryFor = Effect.fn("main.selfUpdateBoundaryFor")(function* (
  identity: AppIdentity.AppIdentity,
  packageJson: string,
) {
  const platform = yield* HostProcess.Platform;
  const appImage =
    platform === "linux" ? yield* Config.option(Config.String("APPIMAGE")) : Option.none<string>();
  const boundary = AppIdentity.selfUpdateBoundary({
    identity,
    platform,
    packageJson,
    appImage,
  });
  if (boundary.disabled && Option.isNone(boundary.unsupported)) {
    yield* Effect.logInfo("updates: macOS Beta self-update inactive (no approved private source)");
  }
  return boundary;
});

// The Device helper's data directory inside userData (docs/adr/0006, point 1): never next to its
// binary, which an update replaces.
const deviceDirectory = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const directory = path.join(Electron.app.getPath("userData"), "device");
  yield* fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 }).pipe(Effect.ignore);
  return directory;
});

const program = Effect.fn("main.program")(function* (
  identity: AppIdentity.AppIdentity,
  appPackageJson: string,
) {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const rawHooks = yield* testHooks;
  const hooks = rawHooks.fixtures
    ? rawHooks
    : {
        ...rawHooks,
        observer: Hardening.makeElectronObserver(identity.displayName),
        openBrowser: openInSystemBrowserFor(identity.displayName),
        notice: systemNoticeFor(identity.displayName),
      };
  // Test only. In reverse acquisition order each marker starts a cleanup interval. A group can
  // own several finalizers, so the last marker alone does not identify a particular call.
  const releasing = (part: string) =>
    hooks.fixtures
      ? Effect.addFinalizer(() => Effect.sync(() => hooks.quitStep(`ending ${part}`)))
      : Effect.void;
  // Released last of the program's scope: a quit's step once every other finalizer ran.
  yield* Effect.addFinalizer(() => Effect.sync(() => hooks.quitStep("finalizers ended")));
  // Electron quits by itself when the last window closes with no listener. Parts end last-started
  // first, so endByLastWindow goes before earlier parts' windows (Agent Desktop's), whose close
  // would start a second quit that holdQuit keeps waiting. This no-op stays to the end (#26).
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const lastWindowKept = () => {};
      Electron.app.on("window-all-closed", lastWindowKept);
      return lastWindowKept;
    }),
    (lastWindowKept) => Effect.sync(() => Electron.app.off("window-all-closed", lastWindowKept)),
  );
  // One app per data folder, before any helper starts: a second start only shows the first one's
  // window. The lock follows userData, so each end-to-end launch with its own has its own.
  if (!Electron.app.requestSingleInstanceLock()) {
    yield* Effect.logInfo("the app already runs; its window shows");
    return;
  }
  // The log also in a file a person can send (LogFile.ts), once this start holds the data folder.
  const log = LogFile.rotatingLog(path.join(Electron.app.getPath("userData"), LogFile.LOG_FOLDER));
  LogFile.teeProcessOutput(log);
  const logFileShown = LogFile.displayPath(log.file, {
    home: Electron.app.getPath("home"),
    appData: Electron.app.getPath("appData"),
    platform,
  });
  // `--quit` with no app running has nothing to quit, and starts none.
  if (Lifecycle.secondStart(process.argv) === "quit") {
    yield* Effect.logInfo("--quit, and the app does not run");
    return;
  }
  // Windows Session 0 (services and non-interactive S4U scheduled tasks) has no visible desktop
  // and no user logon credentials for DPAPI (docs/adr/0005). Exit cleanly with a log message
  // before starting helpers, keystore checks, or windows.
  if (platform === "win32") {
    const session = yield* WindowsSession.check(process.pid);
    if (session.kind === "non-interactive") {
      yield* Effect.logError(WindowsSession.NON_INTERACTIVE_MESSAGE, {
        sessionId: session.sessionId,
      });
      Electron.app.exit(1);
      return;
    }
    if (session.kind === "unknown") {
      yield* Effect.logInfo("windows session check skipped; continuing", {
        reason: session.reason,
      });
    }
  }
  // From here a quit waits for the program's own (Lifecycle.startQuitStep): it is held until the
  // program's before-quit is registered and asked again then. Both listeners end with the scope, so
  // the last app.quit() of the program (main's ensuring) passes, and a start that fails quits too.
  let ownQuitReady = false;
  let quitWasHeld = false;
  let onHeldQuit: (() => void) | undefined;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const holdQuit = (event: Electron.Event) => {
        if (Lifecycle.startQuitStep(ownQuitReady) === "pass") return;
        event.preventDefault();
        if (!quitWasHeld) {
          onHeldQuit?.();
          hooks.quitHeld();
        }
        quitWasHeld = true;
      };
      Electron.app.on("before-quit", holdQuit);
      return holdQuit;
    }),
    (holdQuit) => Effect.sync(() => Electron.app.off("before-quit", holdQuit)),
  );
  // Windows: the same AppUserModelID as the Start menu shortcut, so the hidden-window toast shows.
  if (platform === "win32") Electron.app.setAppUserModelId(Lifecycle.APP_USER_MODEL_ID);
  // A start right after a quiet install (QuietInstall.ts) stays hidden as the app was, though the
  // installer opens it with `--updated`, and says whether the install applied.
  const quietMarkerPath = path.join(Electron.app.getPath("userData"), QuietInstall.MARKER_FILE);
  // Windows: a ready update installs at a start, before any helper or window, and the app ends for
  // its installer; a second start while it runs ends here (StartInstall.ts). A quit only quits.
  const readyPath = path.join(Electron.app.getPath("userData"), StartInstall.READY_FILE);
  const installingPath = path.join(Electron.app.getPath("userData"), StartInstall.INSTALLING_FILE);
  const notInstalledPath = path.join(Electron.app.getPath("userData"), "update-not-installed.json");
  const updateSettingsPath = path.join(Electron.app.getPath("userData"), "updates.json");
  const installsAtStart = platform === "win32" && Electron.app.isPackaged;
  const startStep = installsAtStart
    ? yield* StartInstall.beforeReady({
        readyPath,
        installingPath,
        running: Electron.app.getVersion(),
        notInstalledPath,
      })
    : ({ kind: "start" } as const);
  if (startStep.kind === "wait") {
    yield* Effect.logInfo("updates: an install at the start runs, so this start ends");
    Electron.app.exit(0);
    return;
  }
  if (startStep.kind === "applied") yield* Effect.logInfo("updates: installed at the start");
  if (startStep.kind === "not-applied") {
    yield* Effect.logWarning("updates: the install at the start did not apply", {
      version: startStep.version,
    });
  }
  const quietRestart = yield* QuietInstall.takeMarker(quietMarkerPath);
  const startsHidden =
    Lifecycle.startsHidden(process.argv) ||
    Option.isSome(quietRestart) ||
    (startStep.kind === "applied" && startStep.hidden);
  if (Option.isSome(quietRestart)) {
    const running = Electron.app.getVersion();
    yield* QuietInstall.applied(quietRestart.value, running)
      ? Effect.logInfo("updates: installed quietly", { ...quietRestart.value })
      : Effect.logWarning("updates: a quiet install did not apply", {
          ...quietRestart.value,
          running,
        });
  }
  // The window, once it exists, and whether it should show: a start at the sign-in to Windows is
  // hidden until the person opens the app.
  let mainWindow = Option.none<Electron.BaseWindow>();
  let showWanted = !startsHidden;
  const showWindow = () => {
    showWanted = true;
    if (Option.isNone(mainWindow) || mainWindow.value.isDestroyed()) return;
    const window = mainWindow.value;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  };
  // The app's status column beside the workspace: hidden by default (Matěj, 2026-11-18), shown from
  // the menu, the tray, --show-status or the waiting page. An agent at work shows in the top bar's
  // label (UnifiedTopBar.tsx), not by opening the column.
  let statusShown = Lifecycle.showsStatus(process.argv);
  let statusFullWidth = false;
  let windowControls = Option.none<UnifiedWindow.UnifiedWindowControls>();
  // How the active remote page last ended (Copy status).
  let page: PageOutcome = { outcome: "none" };
  let refreshMenu = () => {};
  // Set once Agent Desktop's controls exist; until then no agent can work.
  let agentWorksNow = () => false;
  // While an agent works, a window that was minimized or hidden (the system's Hide, a minimize)
  // shows again, so the work and its Stop stay in view for the whole hold (docs/adr/0006).
  const keepWindowInView = () => {
    if (quitting || !agentWorksNow() || Option.isNone(mainWindow)) return;
    if (mainWindow.value.isDestroyed()) return;
    const window = mainWindow.value;
    if (window.isMinimized() || !window.isVisible()) showWindow();
  };
  // Only the person opens or hides the column (menu, tray, --show-status): an agent at work never
  // does, since the strip's label with Stop says it (Matěj, 2026-11-23).
  const setStatusShown = (requested: boolean) => {
    statusShown = requested;
    if (requested) showWindow();
    if (Option.isSome(windowControls)) windowControls.value.relayout();
    refreshMenu();
  };
  // Off by default: enables isolated Native Chat partition, pairing scope, session, IPC, and UI.
  const nativeChatEnabled = yield* Config.Boolean(NativeChatView.NATIVE_CHAT_FLAG_ENV).pipe(
    Config.withDefault(false),
  );
  // The Agent Desktop window (DevicePanel.ts): asked for before it can open, it opens once the
  // main window exists, and not before a main window that is to show first shows, which would
  // take the focus and leave the first click into the Agent Desktop window without effect.
  let devicePanel = Option.none<DevicePanel.DevicePanel>();
  let agentDesktopWanted = Lifecycle.secondStart(process.argv) === "agent-desktop";
  let nativeChatWanted =
    nativeChatEnabled && Lifecycle.secondStart(process.argv, true) === "native-chat";
  let mainShown = false;
  const openAgentDesktop = () => {
    if (Option.isNone(devicePanel) || Option.isNone(mainWindow)) {
      agentDesktopWanted = true;
      return;
    }
    const panel = devicePanel.value;
    const main = mainWindow.value;
    if (showWanted && !mainShown && !main.isDestroyed() && !main.isVisible()) {
      main.once("show", () => panel.open());
    } else panel.open();
  };
  let chatLifecycle = Option.none<ChatAccountLifecycle.ChatAccountLifecycle>();
  let requestNativeChat: () => void = () => {
    nativeChatWanted = true;
  };
  const openNativeChat = () => {
    if (!nativeChatEnabled) return;
    requestNativeChat();
    showWindow();
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const secondInstance = (_event: Electron.Event, argv: ReadonlyArray<string>) => {
        hooks.secondInstance();
        const step = Lifecycle.secondStart(argv, nativeChatEnabled);
        if (step === "quit") Electron.app.quit();
        else if (step === "show-status") setStatusShown(true);
        else if (step === "agent-desktop") openAgentDesktop();
        else if (step === "native-chat") openNativeChat();
        else showWindow();
      };
      Electron.app.on("second-instance", secondInstance);
      // A Mac's Dock shows the window again.
      Electron.app.on("activate", showWindow);
      return secondInstance;
    }),
    (secondInstance) =>
      Effect.sync(() => {
        Electron.app.off("second-instance", secondInstance);
        Electron.app.off("activate", showWindow);
      }),
  );
  yield* Effect.promise(() => Electron.app.whenReady());
  // electron-updater reads its feed through Electron's network, so the install waits for the ready
  // app. Without a checked update, or when its installer did not start, the app opens as usual.
  const installStep =
    startStep.kind === "ask"
      ? yield* StartInstall.whenReady({
          version: startStep.version,
          readyPath,
          installingPath,
          settingsPath: updateSettingsPath,
          running: Electron.app.getVersion(),
          hidden: Lifecycle.startsHidden(process.argv),
        }).pipe(Effect.provide(ElectronUpdater.layer))
      : undefined;
  if (startStep.kind === "ask" && installStep !== undefined) {
    if (installStep.kind === "install") {
      yield* Effect.logInfo("updates: the ready update installs before the app opens", {
        version: startStep.version,
      });
      Electron.app.exit(0);
      return;
    }
    yield* Effect.logInfo("updates: the app opens without installing at the start", {
      version: startStep.version,
      reason: installStep.reason,
    });
  }
  // An installer that did not start counts as an install that did not apply: no start tries again.
  const startNotApplied =
    startStep.kind === "not-applied"
      ? startStep.version
      : startStep.kind === "ask" &&
          installStep?.kind === "start" &&
          installStep.reason === "not-started"
        ? startStep.version
        : undefined;
  // A packaged app starts, hidden, when the person signs in: on Windows through its login item
  // (Lifecycle.loginItem), on a Mac through a LaunchAgent of the person's own (MacLoginItem.ts).
  const loginItem = Lifecycle.loginItem({ platform, packaged: Electron.app.isPackaged });
  if (Option.isSome(loginItem)) {
    Electron.app.setLoginItemSettings({
      openAtLogin: loginItem.value.openAtLogin,
      args: [...loginItem.value.args],
      name: loginItem.value.name,
    });
  }
  if (platform === "darwin" && Electron.app.isPackaged) {
    const home = NodeOS.homedir();
    const bundle = MacLoginItem.installedBundle(process.execPath, home);
    if (Option.isSome(bundle)) {
      yield* MacLoginItem.ensureOrTell(
        home,
        bundle.value,
        hooks.notice(messages[localeOf(Electron.app.getLocale())].device.loginItemFailed),
        identity.macLoginItemLabel,
      );
    }
  }
  const appPath = Electron.app.getAppPath();

  // Before any session or page exists, so every request carries it (UserAgent.ts).
  Electron.app.userAgentFallback = withAppToken(
    Electron.app.userAgentFallback,
    Electron.app.getVersion(),
  );
  yield* Hardening.guardAllWebContents(hooks.observer);
  // Native Chat's catalog, once Native Chat starts below.
  let chatCatalog = Option.none<ChatCatalogSession.ChatCatalogSession>();
  // The jump to an Environment (EnvironmentShortcut.ts), with Native Chat: it picks Chat's
  // Environment from its catalog, and the unified window's top bar draws it (ShellBridge.ts).
  let environmentSwitcher = Option.none<EnvironmentSwitcher.EnvironmentSwitcher>();
  // The switcher's Environments, from Native Chat's catalog once it starts.
  const switcherEnvironments = (): ReadonlyArray<EnvironmentSwitcher.SwitcherEnvironment> =>
    Option.match(chatCatalog, {
      onNone: () => [],
      onSome: (session) => session.switcherEnvironments(),
    });
  // The 0248 frame around the Environment shown: the switcher's choice, else the catalog's first.
  const shownFrame = (switcher: EnvironmentSwitcher.EnvironmentSwitcher) =>
    Effect.map(switcher.state, (state) =>
      EnvironmentFrame.frameOf(
        Option.getOrUndefined(EnvironmentSwitcher.shownOf(switcherEnvironments(), state)),
      ),
    );
  if (nativeChatEnabled) {
    const switcher = yield* EnvironmentSwitcher.make(switcherEnvironments, () => {
      if (Option.isSome(windowControls)) windowControls.value.environmentChanged();
    });
    environmentSwitcher = Option.some(switcher);
    const run = Effect.runForkWith(yield* Effect.context<never>());
    yield* EnvironmentShortcut.catchSwitcherShortcut(
      (yield* HostProcess.Platform) === "darwin",
      () =>
        run(
          switcher.toggle.pipe(
            Effect.flatMap((dialog) =>
              Effect.logInfo(`Environment switcher ${dialog === "Open" ? "opened" : "closed"}`),
            ),
          ),
        ),
    );
  }
  yield* Hardening.hardenSession(Electron.session.defaultSession);
  yield* LocalScheme.serve(path.join(appPath, "dist-ui"), { fixtures: hooks.fixtures });
  yield* releasing("the app's local scheme");

  // The helpers live in a scope of their own, which the updater closes before it installs: on
  // Windows a running helper keeps its .exe locked (docs/adr/0005, point 5).
  const helpersScope = yield* Scope.fork(yield* Effect.scope);
  const helpers = yield* Helpers.startAll(
    yield* helperBinaries(hooks.tailnetHelper, hooks.deviceHelper),
    hooks.fixtures ? hooks.quitStep : undefined,
  ).pipe(Scope.provide(helpersScope));
  yield* releasing("the helpers");
  for (const helper of helpers) {
    if (Option.isSome(helper.connection)) {
      hooks.helperStarted(helper.status.name, helper.connection.value.pid);
    }
  }
  const keystore = keystoreOn(yield* HostProcess.Platform, !Electron.app.isPackaged);
  yield* KeystoreCheck.run({
    keystore,
    userData: Electron.app.getPath("userData"),
    appVersion: Electron.app.getVersion(),
    allowWithoutKeystore: !Electron.app.isPackaged,
  });
  const stateRoot = path.join(Electron.app.getPath("userData"), "tailnets");
  // The app's own sign-in with Lazurio Auth, one for the person's networks and Agent Desktop.
  // The address of the account's sign-in under way; a change reaches the windows' status.
  // Agent Desktop's window follows it too, for the address under a switch that waits.
  const signInListeners = new Set<() => void>();
  const signInAddress = SignInAddress.make(() => {
    broadcastStatus();
    for (const listener of signInListeners) listener();
  });
  const auth = yield* Effect.service(AuthClient.AuthClient).pipe(
    Effect.provide(
      AuthClient.layer({
        ...Option.match(hooks.authIssuer, {
          onNone: () => ({}),
          onSome: (issuer) => ({ issuer }),
        }),
        ...Option.match(hooks.revocationWithin, {
          onNone: () => ({}),
          onSome: (millis) => ({ revocationWithin: Duration.millis(millis) }),
        }),
        keystore,
        sessionPath: path.join(Electron.app.getPath("userData"), "auth", "session.sealed"),
        unrevokedOnRestart: process.argv.includes(SIGN_OUT_UNREVOKED_ARG),
        allowWithoutKeystore: !Electron.app.isPackaged,
        // The address of a sign-in under way, which the network bar may copy (SignInIpc).
        openBrowser: (address: string) => {
          signInAddress.offer(address);
          return hooks.openBrowser(address);
        },
        // A sign-in for a browser elsewhere: the address only, to copy (SignInIpc).
        offerAddress: (address: string) =>
          Effect.sync(() => {
            signInAddress.offer(address);
            if (hooks.signInOffered !== undefined) hooks.signInOffered(address);
          }),
        locale: localeOf(Electron.app.getLocale()),
        nativeChatEnabled,
      }).pipe(Layer.provide(FetchHttpClient.layer)),
    ),
  );
  // A sign-out that Lazurio Auth did not answer, even before a quit, is revoked from the start on.
  yield* auth.revokeLeftOver.pipe(
    Effect.repeat(Schedule.spaced(AuthClient.REVOKE_AGAIN_EVERY)),
    Effect.forkScoped,
  );
  yield* releasing("the revocation left over");
  // Networks belong to the signed-in account (SignedOutNetworks): a packaged app that starts
  // signed out removes their list and states and starts no network, so no node signs in through
  // the browser's single sign-on. Development keeps its own tailnets for its tests.
  const accountHoldsNetworks =
    Electron.app.isPackaged ||
    (yield* Config.Boolean("LAZURIO_APP_E2E_NETWORK_MISSING").pipe(Config.withDefault(false)));
  const networkPaths = { directory: yield* savedDirectoryPath(), stateRoot };
  const networksWaitForSignIn = accountHoldsNetworks && (yield* auth.state) === "signedOut";
  if (networksWaitForSignIn) yield* SignedOutNetworks.clear(networkPaths);
  const joining = yield* tailnetsToJoin(identity.macUserDefaultsDomain);
  // Without the Organization's network, a page of it says what is missing in the page's place
  // (UnifiedWindow, kind "network"); the status column, a surface for support, stays hidden.
  const tailnetHelper = helpers.find((helper) => helper.status.name === "lazurio-tailnet");
  const tailnets: Tailnet.Tailnets =
    tailnetHelper !== undefined && Option.isSome(tailnetHelper.connection) && !networksWaitForSignIn
      ? yield* Tailnet.run({
          connection: tailnetHelper.connection.value,
          tailnets: joining.tailnets,
          session: Electron.session.fromPartition(UnifiedWindow.REMOTE_PARTITION),
          observer: hooks.observer,
          stateRoot,
          stateKeyOf: (keyFile) =>
            NodeKeys.stateKey({
              keystore,
              path: keyFile,
              allowWithoutKeystore: !Electron.app.isPackaged,
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            ),
        })
      : Tailnet.noTailnets;
  yield* releasing("the tailnets");
  // The right panel's sessions (PanelSessions), active with Native Chat (round 7.3).
  const panelSessions = nativeChatEnabled
    ? Option.some(
        yield* PanelSessions.make({
          fromPartition: (partition) => Electron.session.fromPartition(partition),
          harden: (session) => Hardening.hardenSession(session),
          route: tailnets.routeSession,
          signInKey: auth.sessionId.pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.succeedNone,
                onSome: (id) => Effect.asSome(PanelSessions.signInKeyOf(id)),
              }),
            ),
          ),
          partitionsDirectory: path.join(Electron.app.getPath("userData"), "Partitions"),
        }),
      )
    : Option.none<PanelSessions.PanelSessions>();
  // Agent Desktop (docs/adr/0006): the Device helper of the helpers list, if this build has it.
  // Its service reads the helper outside the helpers' scope, so the helper's last message after
  // Shutdown reaches the updater; without the helper the computer is always idle.
  const deviceHelper = helpers.find((helper) => helper.status.name === DeviceService.DEVICE_HELPER);
  const device =
    deviceHelper !== undefined && Option.isSome(deviceHelper.connection)
      ? Option.some(
          yield* DeviceService.run({
            connection: deviceHelper.connection.value,
            dataDirectory: yield* deviceDirectory,
            computerName: NodeOS.hostname(),
            tailnets,
          }),
        )
      : Option.none<DeviceService.DeviceService>();
  yield* releasing("the Device service");
  // macOS's permissions for its engine: on a Mac a switch goes on only with both, and the window
  // leads through them, offered at the first start (MacPermissions).
  const permissions = yield* MacPermissions.make({
    ...Option.match(hooks.macPermissions, {
      onNone: () => ({ platform, system: electronPermissions }),
      onSome: (system) => ({ platform: "darwin", system }),
    }),
    store: MacPermissions.fileStore(
      fileSystem,
      path.join(Electron.app.getPath("userData"), "permission-guide.json"),
    ),
    offer: PERMISSION_GUIDE_AT_FIRST_START,
  });
  // Its switches (contract v3): the Environments the person added, the app's own sign-in with
  // Lazurio Auth and a hand-over for each channel. A switch the person left on goes on again at the
  // start (docs/adr/0006, consent until revoked).
  const deviceEnvironments = yield* DeviceEnvironments.open(
    path.join(Electron.app.getPath("userData"), "agent-desktop-environments.json"),
  );
  const switchNotice = (origin: string, problem: DeviceSwitchProblem | "permissions") => {
    const { name } = namedEnvironment(origin, deviceEnvironments.names(origin));
    const words = messages[localeOf(Electron.app.getLocale())].device;
    return hooks.notice(
      (problem === "permissions" ? words.permissionsNotice : words.offNotice).replace(
        "{name}",
        name,
      ),
    );
  };
  const switches: DeviceSwitches.DeviceSwitches = Option.isSome(device)
    ? yield* DeviceSwitches.run({
        device: device.value,
        // A switch's sign-in owns the address it opens, so it goes when that sign-in ends.
        auth: { ...auth, signIn: signInAddress.attempt(auth.signIn) },
        environments: deviceEnvironments,
        // The Environment's names from its Lazurio, read as the main window's page reads them:
        // with that window's session, so its cookie and its tailnet's proxy, and nothing more.
        readNames: (origin) =>
          ShellNames.read(origin, (url, init) =>
            Electron.session.fromPartition(UnifiedWindow.REMOTE_PARTITION).fetch(url, init),
          ),
        permissions,
        offByItself: switchNotice,
      })
    : yield* DeviceSwitches.withoutDevice({
        state: deviceHelper === undefined ? "absent" : "failed",
        auth,
        environments: deviceEnvironments,
      });
  yield* releasing("the Device switches");
  // Without a Device helper no switch can go on: each the person left on says so.
  if (Option.isNone(device)) {
    for (const origin of deviceEnvironments.origins()) {
      if (deviceEnvironments.leftOn(origin)) {
        yield* switchNotice(origin, { from: "app", reason: "helper-unavailable" });
      }
    }
  }
  const openWindow = Effect.sync(openAgentDesktop);
  // The person's sign-out ends whole, the revocation at Lazurio Auth included, before the app
  // starts again without its networks (SignedOutNetworks); a quit in between would cut it off.
  let signingOut = false;
  // An uncertain local sign-out takes precedence over a remote retry.
  const unrevokedNow = Effect.gen(function* () {
    const local = yield* auth.signOutLocalProblem;
    if (Option.isSome(local)) return local.value;
    if (!(yield* auth.signOutUnrevoked)) return undefined;
    return (yield* auth.signOutRetries) ? ("retrying" as const) : ("expires" as const);
  });
  let signOutUnrevoked = yield* unrevokedNow;
  const restartWithoutNetworks = Effect.suspend(() =>
    quitting || restartRequested || networksWaitForSignIn || !accountHoldsNetworks
      ? Effect.void
      : // The removal first, whether or not the change of the account's state got to it.
        SignedOutNetworks.clear(networkPaths).pipe(
          Effect.andThen(
            Effect.logInfo("auth: signed out, so the app starts again without networks"),
          ),
          Effect.andThen(
            Effect.suspend(() =>
              hooks.restartApp(
                signOutUnrevoked
                  ? [...argsWithoutHidden(), SIGN_OUT_UNREVOKED_ARG]
                  : argsWithoutHidden(),
              ),
            ),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        ),
  );
  const signOutApp = Effect.suspend(() => {
    signingOut = true;
    return restartGate.hold.pipe(
      Effect.andThen(
        Effect.suspend(() =>
          Option.isSome(chatLifecycle) ? chatLifecycle.value.signOut : Effect.void,
        ),
      ),
      Effect.andThen(PanelSessions.signOutClearing(switches.signOut, panelSessions)),
    );
  }).pipe(
    Effect.ensuring(
      Effect.suspend(() => {
        signingOut = false;
        // The sign-out's own restart, then every restart asked for meanwhile: one for all. First
        // the window says whether the token stayed unrevoked.
        return unrevokedNow.pipe(
          Effect.flatMap((unrevoked) =>
            Effect.sync(() => {
              signOutUnrevoked = unrevoked;
              broadcastStatus();
            }),
          ),
          Effect.andThen(restartWithoutNetworks),
          Effect.andThen(restartGate.release),
        );
      }),
    ),
  );
  const deviceControls: DeviceIpc.DeviceControls = {
    ...switches,
    current: () => ({
      ...switches.current(),
      ...(Option.isSome(signInAddress.current()) ? { signInCopyable: true as const } : {}),
    }),
    subscribe: (listener) => {
      signInListeners.add(listener);
      const stop = switches.subscribe(listener);
      return () => {
        signInListeners.delete(listener);
        stop();
      };
    },
    signOut: signOutApp,
    openWindow,
    openPermissionSettings: permissions.openSettings,
    askScreenRecording: permissions.askScreen,
    checkScreenCapture: permissions.checkCapture,
    answerPermissionGuide: permissions.answer,
    restartApp: permissions.restartApp,
  };
  // The guide's window at the first start, and after macOS quit and reopened the app for Screen
  // Recording; not at a start at sign-in, which stays hidden.
  if (permissions.opensAtStart && !startsHidden) openAgentDesktop();
  const panelServices = yield* Effect.context<never>();
  devicePanel = Option.some(
    yield* DevicePanel.make({
      preloadPath: path.join(appPath, "dist-electron", "preload.cjs"),
      title: "Agent Desktop",
      parent: () => mainWindow,
      focused: () => Effect.runForkWith(panelServices)(permissions.refresh),
    }),
  );
  yield* releasing("the Device panel");
  // While the window shows the permissions, they are read again every 2 seconds, so the block goes
  // once both are allowed; the switch stays off until the person turns it on.
  yield* Effect.suspend(() =>
    Option.isSome(devicePanel) && devicePanel.value.visible() ? permissions.refresh : Effect.void,
  ).pipe(Effect.repeat(Schedule.spaced("2 seconds")), Effect.forkScoped);
  yield* releasing("the permissions' refresh");
  // The updater's view of the computer: the configured helper's, or the default (always idle).
  const idleByDefault = yield* DeviceActivity;
  const deviceActivity = Option.getOrElse(
    Option.flatMap(device, (service) => service.activity),
    () => idleByDefault,
  );
  // Set once the person quits or closes the last window: a failed install then lets the app end
  // instead of starting it again.
  let quitting = false;
  // Squirrel.Mac's quitAndInstall (the window's Restart on a Mac) emits this, then closes every
  // window and quits once none is left; no before-quit comes first. A window that only hid would
  // keep the app running and the installer waiting, so the quit counts from here.
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const forUpdate = () => {
        quitting = true;
        restartGate.quit();
      };
      Electron.autoUpdater.on("before-quit-for-update", forUpdate);
      return forUpdate;
    }),
    (forUpdate) => Effect.sync(() => Electron.autoUpdater.off("before-quit-for-update", forUpdate)),
  );
  yield* releasing("the update's own quit");
  const updateBoundary = yield* selfUpdateBoundaryFor(identity, appPackageJson);
  // The update feed's GitHub repository, from the packaged app's own app-update.yml; none in
  // development, macOS Beta, or a trial build's local feed, so Beta never queries public GitHub.
  const feedRepository =
    Electron.app.isPackaged && updateBoundary.allowPublicFeed
      ? yield* fileSystem.readFileString(path.join(process.resourcesPath, "app-update.yml")).pipe(
          Effect.map(ReleaseFeed.repositoryOfUpdateConfig),
          Effect.orElseSucceed(() => Option.none()),
        )
      : Option.none();
  // GitHub's answer without following a redirect (ReleaseFeed.Answer); Electron's net.fetch with
  // redirect "manual" fails instead of answering, so this asks with net.request.
  const githubGet = (url: string) =>
    Effect.callback<ReleaseFeed.Answer, ReleaseFeed.ReleaseFeedError>((resume, signal) => {
      const request = Electron.net.request({ url, redirect: "manual" });
      const fail = (cause: unknown) =>
        resume(Effect.fail(new ReleaseFeed.ReleaseFeedError({ cause })));
      request.on("redirect", (status, _method, location) => {
        resume(Effect.succeed({ status, location, text: "" }));
        request.abort();
      });
      request.on("response", (response) => {
        const decoder = new TextDecoder();
        let text = "";
        response.on("data", (chunk) => {
          text += decoder.decode(chunk, { stream: true });
        });
        response.on("end", () =>
          resume(
            Effect.succeed({
              status: response.statusCode,
              location: undefined,
              text: text + decoder.decode(),
            }),
          ),
        );
        response.on("error", fail);
      });
      request.on("error", fail);
      signal.addEventListener("abort", () => request.abort());
      request.end();
    }).pipe(Effect.timeout("30 seconds"));
  const isQuitting = () => quitting || quitWasHeld;
  const updates: Updates.Updates = yield* Updates.make({
    isQuitting,
    appVersion: Electron.app.getVersion(),
    packaged: Electron.app.isPackaged,
    unsupported: updateBoundary.unsupported,
    settingsPath: updateSettingsPath,
    notInstalledPath,
    quietMarkerPath,
    ...(updateBoundary.channelLocked ? { channelLocked: true } : {}),
    ...(updateBoundary.disabled ? { disabled: true } : {}),
    ...(Option.isSome(quietRestart) &&
    !QuietInstall.applied(quietRestart.value, Electron.app.getVersion())
      ? { quietNotApplied: quietRestart.value.to }
      : startNotApplied !== undefined
        ? { quietNotApplied: startNotApplied }
        : {}),
    ...(installsAtStart ? { installAtStart: { readyPath } } : {}),
    // The switches stop first, quietly: a helper that ends for an install is no switch going off.
    stopHelpers: switches.appEnds.pipe(Effect.andThen(Scope.close(helpersScope, Exit.void))),
    // The tailnet nodes hang on their helper's connection, so a failed install brings everything
    // back by starting the app again, unless the person is quitting it.
    restartHelpers: Effect.sync(() => {
      // During a prepared quit the run loop owns cleanup and the final quit.
      if (holdForQuit && isQuitting()) return;
      if (!quitting) Electron.app.relaunch();
      Electron.app.exit(0);
    }),
    channelHasRelease: (channel) =>
      Option.isSome(feedRepository)
        ? ReleaseFeed.channelHasRelease(feedRepository.value, channel, githubGet)
        : Effect.succeedNone,
  }).pipe(
    Effect.provide(ElectronUpdater.layer),
    Effect.provideService(DeviceActivity, deviceActivity),
  );
  const holdForQuit = platform === "darwin" ? updates.holdForQuit : undefined;
  const quitRequested = Deferred.makeUnsafe<Effect.Effect<void>>();
  const endProgram = (how: string) => () => {
    if (holdForQuit && Deferred.isDoneUnsafe(quitRequested)) return;
    if (holdForQuit) quitting = true;
    // Read once before any wait. An earlier quit before Updates existed chose nothing.
    // Joining an interrupted owner must still let the program clean up.
    const finish =
      holdForQuit && !quitWasHeld
        ? updates.installOnQuit.pipe(
            Effect.asVoid,
            Effect.catchCauseIf(Cause.hasInterruptsOnly, () => Effect.void),
          )
        : Effect.void;
    // The app ends from here on, also without a before-quit (the last window gone): no restart.
    hooks.programEnds(how);
    restartGate.quit();
    Deferred.doneUnsafe(quitRequested, Effect.succeed(finish));
    if (hooks.fixtures && how === "window-all-closed") hooks.quitStep("window-all-closed handled");
  };
  // The startup listener can see a quit before the regular listener takes over.
  if (holdForQuit) onHeldQuit = endProgram("before-quit");
  yield* releasing("the updates");
  // Windows: the ready update installs by itself while nobody uses the app (QuietInstall.ts). One
  // quiet install per version in a run; one that did not apply is remembered by the updater
  // (quietNotApplied) and left to the person in later starts too.
  if (platform === "win32" && Electron.app.isPackaged) {
    const threshold = QuietInstall.idleThreshold(
      Electron.app.getVersion(),
      Option.getOrUndefined(yield* Config.option(Config.String(QuietInstall.TRIAL_IDLE_VARIABLE))),
    );
    const tried = new Set<string>();
    // The windows and the computer's input now, for the first look and again before the install.
    const calmNow = () => ({
      windowsHidden:
        (Option.isNone(mainWindow) ||
          mainWindow.value.isDestroyed() ||
          !mainWindow.value.isVisible()) &&
        !(Option.isSome(devicePanel) && devicePanel.value.visible()),
      idleState: Electron.powerMonitor.getSystemIdleState(threshold),
      idleSeconds: Electron.powerMonitor.getSystemIdleTime(),
      threshold,
    });
    const quietTick = Effect.suspend(() => {
      const state = updates.current().state;
      const ready = state.phase === "ready" ? Option.some(state.version) : Option.none<string>();
      const calm = calmNow();
      const conditions: QuietInstall.QuietConditions = {
        platform,
        ready,
        leftForPerson: updates.leftForPerson(),
        tried: Option.isSome(ready) && tried.has(ready.value),
        ...calm,
      };
      if (!QuietInstall.mayInstallQuietly(conditions) || Option.isNone(ready)) return Effect.void;
      const version = ready.value;
      const { idleSeconds } = calm;
      return Effect.logInfo("updates: a quiet install starts", { version, idleSeconds }).pipe(
        Effect.andThen(
          updates.installQuietly(Effect.sync(() => QuietInstall.stillCalm(calmNow()))),
        ),
        // An agent at work or the app in use again leaves the update ready for a later calm; any
        // other end counts as tried.
        Effect.tap(() =>
          Effect.sync(() => {
            if (updates.current().state.phase !== "ready") tried.add(version);
          }),
        ),
      );
    });
    yield* quietTick.pipe(
      Effect.delay(QuietInstall.QUIET_CHECK_EVERY),
      Effect.repeat(Schedule.spaced(QuietInstall.QUIET_CHECK_EVERY)),
      Effect.forkScoped,
    );
    yield* Effect.logInfo("updates: quiet install on", { idleSeconds: threshold });
  }
  // The start after a quit that could not install the update says so: in the window's bar, which
  // needs no permission, and as a notice, which a Mac may not show. Each start says it again until
  // the strip showed it (updateWaitsShown), since another label may hold the strip for a whole run.
  const notInstalled = updates.unnoticed();
  let updateWaits = Option.getOrNull(notInstalled);
  if (Option.isSome(notInstalled)) {
    const words = messages[localeOf(Electron.app.getLocale())].updates;
    yield* hooks.notice(
      (notInstalled.value.reason === "administrator"
        ? words.noticeAdministrator
        : words.noticeFailed
      ).replace("{version}", notInstalled.value.version),
    );
  }
  let account = yield* auth.state;
  const initialChatAccount = yield* auth.chatAccount;
  // A Chat request belongs to this launch. After a restart a new request must work even
  // when the person already signed out of the older session and no record remains.
  let chatRequested = false;
  let legacyChatSession = initialChatAccount.status === "needs-sign-in";
  const chatSignInRequired = () => chatRequested && (account === "signedOut" || legacyChatSession);
  // Another account than the last one on this computer, once it signed in (AuthClient.otherAccount).
  let otherAccount: string | undefined;
  // Set when the session lacks the directory's scope, until a read succeeds or the app signs out.
  let needsSignIn = false;
  // Why the latest read of the person's networks was not taken, and which networks of the latest
  // read are routed by their control server's suffix or left out.
  let networksProblem: NetworksProblem | null = null;
  let networksByControlServer: ReadonlyArray<string> = [];
  let networksSkipped: ReadonlyArray<string> = [];
  const status = (): AppStatus => ({
    appVersion: Electron.app.getVersion(),
    generation: "GEN4",
    helpers: helpers.map((helper) => helper.status),
    tailnets: tailnets.current(),
    networkMissing: joining.networkMissing,
    networksWaitForSignIn:
      networksWaitForSignIn && account === "signedOut" && joining.tailnets.length > 0,
    ...(otherAccount === undefined ? {} : { otherAccount }),
    ...(signOutUnrevoked === undefined ? {} : { signOutUnrevoked }),
    tailnetSource: joining.source,
    account: account === "signedOut" ? "signed-out" : needsSignIn ? "needs-sign-in" : "signed-in",
    ...(chatSignInRequired() ? { chatSignInRequired: true } : {}),
    networksProblem,
    networksByControlServer,
    networksSkipped,
    ...(signInAddress.inProgress() ? { signingIn: true } : {}),
    signInCopyable: Option.isSome(signInAddress.current()),
    updates: updates.current(),
    updateWaits,
    page,
    ...(statusFullWidth ? { statusFullWidth: true } : {}),
  });
  // Every change of status goes to every local window, from before the first window exists. A
  // window reads the status after subscribing to these messages, so no change falls between.
  let labelShown = false;
  const broadcastStatus = () => {
    const current = status();
    for (const contents of Hardening.localViews()) {
      contents.send(STATUS_CHANGED_CHANNEL, current);
    }
    // Without a page or Chat the strip takes height only while its label says something.
    if ((stripLabelOf(null, current) !== "none") !== labelShown) {
      labelShown = !labelShown;
      if (Option.isSome(windowControls)) windowControls.value.relayout();
    }
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => tailnets.subscribe(broadcastStatus)),
    (stop) => Effect.sync(stop),
  );
  yield* releasing("the tailnet status subscription");
  // The menus offer the ready update by its version (AppMenu.readyVersion): they follow its changes.
  const updateListeners = new Set<() => void>();
  let menuReadyVersion: string | null = null;
  yield* updates.changes.pipe(
    Stream.runForEach(() =>
      Effect.sync(() => {
        broadcastStatus();
        if (AppMenu.readyVersion(updates.current().state) !== menuReadyVersion) refreshMenu();
        for (const listener of updateListeners) listener();
      }),
    ),
    Effect.forkScoped,
  );
  yield* releasing("the updates' changes");
  // Check for updates in the menus: installs the ready update as the window's Restart does,
  // otherwise looks for one now and shows the app's status, where Updates says what it found.
  const checkUpdates = () => {
    if (holdForQuit && isQuitting()) return;
    const ready = AppMenu.readyVersion(updates.current().state);
    if (ready === null) {
      setStatusShown(true);
      // Below the networks and Agent Desktop, Updates may lie out of view in a low window.
      for (const contents of Hardening.localViews()) contents.send(SHOW_UPDATES_CHANNEL);
    }
    Effect.runForkWith(services)(
      ready === null
        ? Effect.logInfo("updates: check chosen in the menu").pipe(Effect.andThen(updates.check))
        : Effect.logInfo("updates: restart chosen in the menu", { version: ready }).pipe(
            Effect.andThen(updates.install),
          ),
    );
  };
  yield* auth.changes.pipe(
    Stream.runForEach((state) =>
      Effect.gen(function* () {
        const other = yield* auth.otherAccount;
        otherAccount = Option.getOrUndefined(other);
        if (state === "signedIn") {
          legacyChatSession = (yield* auth.chatAccount).status === "needs-sign-in";
          signOutUnrevoked = undefined;
        }
        account = state;
        signInAddress.clear();
        if (state === "signedOut") {
          needsSignIn = false;
          networksProblem = null;
        }
        broadcastStatus();
      }).pipe(
        // A sign-out: the networks' list and states go. When the networks run, the app starts
        // again so the nodes stop: after the person's sign-out ended (signOutApp), or at once for
        // a session that ended by itself, as when Lazurio Auth refuses its refresh.
        Effect.andThen(
          state === "signedOut" && accountHoldsNetworks
            ? SignedOutNetworks.clear(networkPaths).pipe(
                Effect.andThen(
                  Effect.suspend(() => (signingOut ? Effect.void : restartWithoutNetworks)),
                ),
              )
            : // A sign-in of an app that started without networks: those of IT's policy or the
              // person's setting start with the next start; the directory's restart on its own.
              state === "signedIn" &&
                networksWaitForSignIn &&
                joining.source !== "lazurio-auth" &&
                joining.source !== "built-in"
              ? Effect.suspend(() =>
                  quitting || restartRequested
                    ? Effect.void
                    : Effect.logInfo(
                        "auth: signed in, so the app starts again with its networks",
                      ).pipe(Effect.andThen(hooks.restartApp(argsWithoutHidden()))),
                )
              : Effect.void,
        ),
      ),
    ),
    Effect.forkScoped,
  );
  yield* releasing("the sign-in's changes");
  // Each time the window's front page enters the Overview, one at most waiting: a moment for the
  // directory to read the person's networks again (NetworkDirectory.entersOverview).
  const overviewEntered = yield* Queue.sliding<void>(1);
  let frontPage: string | undefined;
  // The person's networks after each sign-in and at the start of a signed-in app, then again a few
  // times while the Overview stores a new member's membership, unless IT's policy or the person's
  // setting names them. A new list starts the app again, fixed for its run.
  if (joining.source === "lazurio-auth" || joining.source === "built-in") {
    yield* NetworkDirectory.follow({
      auth,
      savedPath: yield* savedDirectoryPath(),
      inUse: joining.directoryText,
      computer: NodeOS.hostname(),
      overviewEntered: Stream.fromQueue(overviewEntered),
      onRead: (outcome) =>
        Effect.sync(() => {
          if (outcome.kind !== "not-read") needsSignIn = outcome.kind === "needs-sign-in";
          networksProblem = outcome.kind === "not-read" ? outcome.problem : null;
          if (outcome.kind === "read") {
            networksByControlServer = outcome.byControlServer;
            networksSkipped = outcome.skipped;
          }
          broadcastStatus();
        }),
      // A new list starts the app again once no agent works, with the run's one restart.
      changed: NetworkDirectory.restartWhenIdle(
        () => agentWorksNow(),
        Effect.suspend(() =>
          quitting || restartRequested
            ? Effect.void
            : Effect.logInfo("network directory changed, so the app starts again").pipe(
                Effect.andThen(hooks.notice(text.networksChanged)),
                Effect.andThen(hooks.restartApp(argsWithoutHidden())),
              ),
        ),
      ),
    });
    yield* releasing("the network directory");
  }
  // Only the app's local windows may start the sign-in for the person's networks.
  yield* SignInIpc.serve(
    signInAddress.attempt(auth.signIn),
    signOutApp,
    Effect.suspend(() =>
      Option.match(signInAddress.current(), {
        onNone: () => Effect.fail(new SignInIpc.NoSignInUnderWay()),
        onSome: (address) => Effect.promise(async () => Electron.clipboard.writeText(address)),
      }),
    ),
    signInAddress.attempt(auth.signInElsewhere),
    auth.finishElsewhere,
    auth.dismissOtherAccount.pipe(
      Effect.andThen(
        Effect.sync(() => {
          otherAccount = undefined;
          broadcastStatus();
        }),
      ),
    ),
  );
  yield* releasing("the sign-in's IPC");
  // The window follows AuthClient, a cheap read each second: a later attempt in this run that
  // revokes the token ends the warning, whenever that came.
  yield* unrevokedNow.pipe(
    Effect.flatMap((now) =>
      Effect.sync(() => {
        if (now === signOutUnrevoked) return;
        signOutUnrevoked = now;
        broadcastStatus();
      }),
    ),
    Effect.repeat(Schedule.spaced("1 second")),
    Effect.forkScoped,
  );
  yield* releasing("the unrevoked sign-out's notice");
  // Only the app's local windows may pick the channel or install (UpdatesIpc.ts).
  yield* UpdatesIpc.serve(updates);
  yield* releasing("the updates' IPC");
  // Only the app's local windows see Agent Desktop's state and may press Stop (DeviceIpc.ts).
  yield* DeviceIpc.serve(deviceControls);
  yield* releasing("the Device's IPC");
  // Feature-flagged Native Chat (default off): only when LAZURIO_APP_NATIVE_CHAT=true does the app
  // harden verified per-account `persist:lazurio-chat-account-v1-*`, serve the Chat bundle, and
  // open Chat once verified live. When off, zero partition/IPC/UI side effects occur.
  const pageServices = yield* Effect.context<never>();
  const onRemotePageShown = (url: string, session: Electron.Session, source: "main" | "panel") => {
    frontPage = RemotePageWatch.routePageShown({
      source,
      url,
      frontPage,
      entersOverview: NetworkDirectory.entersOverview,
      onShellNames: () => {
        if (Option.isNone(chatCatalog)) return;
        const origin = environmentOriginOf(url);
        if (origin === undefined) return;
        Effect.runForkWith(pageServices)(
          chatCatalog.value.readNames(origin, (fetchUrl, init) => session.fetch(fetchUrl, init)),
        );
      },
      onDevicePageShown: (shown) => switches.pageShown(shown),
      onOverviewEntered: () => {
        Queue.offerUnsafe(overviewEntered, undefined);
      },
    });
  };
  const onPageOutcome = (outcome: PageOutcome) => {
    page = outcome;
    broadcastStatus();
  };
  const servedByTailnet = (address: string): boolean => {
    const url = URL.parse(address);
    return url !== null && Option.isSome(tailnets.proxyFor(url.hostname));
  };
  const servingTailnet = (address: string): string | undefined =>
    Tailnet.servingTailnet(joining.tailnets, address);
  const isNetworkMissing = (): boolean => joining.networkMissing || networksWaitForSignIn;
  let nativeChatOptions = Option.none<UnifiedWindow.UnifiedWindowNativeChat>();
  if (nativeChatEnabled) {
    const chatBundleLockText = yield* fileSystem.readFileString(
      path.join(appPath, "chat-bundle.lock"),
    );
    const chatBundleLock = yield* decodeChatBundleLock(chatBundleLockText);
    // Even test records wait for live account verification in ChatAccountLifecycle.
    const catalog = yield* ChatCatalogSession.make(auth.sessionId, [], () => {
      if (Option.isSome(windowControls)) windowControls.value.clearPanel();
    });
    if (hooks.nativeChatEnvironments.length === 0) {
      yield* catalog.read(Effect.sync(NativeChatCatalog.noEnvironments.views));
    }
    chatCatalog = Option.some(catalog);
    const chatTransport = NativeChatTransport.makeTransport({ proxyFor: tailnets.proxyFor });
    const chatManager = yield* NativeChatSession.make({
      auth,
      transport: chatTransport,
      keystore,
      storageDir: path.join(Electron.app.getPath("userData"), "native-chat"),
      allowWithoutKeystore: !Electron.app.isPackaged,
    });
    const nativeChatText = messages[localeOf(Electron.app.getLocale())].nativeChat;
    const relay = yield* NativeChatRelay.serveNativeChatRelay({
      catalog,
      session: chatManager,
      transport: chatTransport,
      clockSkewMessage: nativeChatText.clockSkew,
      retryLabel: nativeChatText.retry,
      openExternal: (url) =>
        Electron.shell.openExternal(url).then(
          () => true,
          () => false,
        ),
    });
    yield* Effect.acquireRelease(
      Effect.sync(() => catalog.onChange(relay.notifyEnvironmentsChanged)),
      (stop) => Effect.sync(stop),
    );
    const chatBundleDirectory = path.join(appPath, "dist-chat");
    const openVerifiedChatSession = Effect.fn("main.openVerifiedChatSession")(function* (
      partition: string,
    ) {
      const prepared = yield* Effect.gen(function* () {
        const chatSession = yield* NativeChatView.hardenChatSession({ partition });
        yield* LocalScheme.serveChatBundle(chatBundleDirectory, {
          session: chatSession,
          inlineScriptHashes: chatBundleLock.inlineScriptHashes,
          fixtures: hooks.fixtures,
          proxyEnvironmentRequest: relay.handleEnvironmentHttpRequest,
        });
        return chatSession;
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.option,
      );
      return prepared;
    });
    const startInChat = nativeChatWanted;
    chatRequested = startInChat;
    nativeChatWanted = false;
    const lifecycle = yield* ChatAccountLifecycle.make({
      currentAccount: auth.chatAccount,
      openSession: openVerifiedChatSession,
      relay,
      catalog,
      switcher: environmentSwitcher,
      windowControls: () => windowControls,
      testEnvironments: hooks.nativeChatEnvironments,
      initialSnapshot: initialChatAccount,
      initialWanted: startInChat,
    });
    chatLifecycle = Option.some(lifecycle);
    requestNativeChat = () => {
      chatRequested = true;
      if (chatSignInRequired()) {
        setStatusShown(true);
        // Move the keyboard out of Overview only on this request, never on a status update.
        if (Option.isSome(windowControls)) windowControls.value.focusStatus();
        // Revealing the existing column beside Overview need not change its layout mode.
        broadcastStatus();
      }
      Effect.runForkWith(panelServices)(lifecycle.requestChat(true));
    };
    yield* auth.chatAccountChanges.pipe(
      Stream.runForEach((snapshot) => lifecycle.reconcile(snapshot)),
      Effect.forkScoped,
    );
    // Cold start restores sealed sessions as unverified: confirm live with Lazurio Auth before
    // opening the account's Chat partition; keep Chat closed while offline and retry until verified.
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        for (;;) {
          const current = yield* auth.chatAccount;
          if (current.status !== "unverified") return;
          const outcome = yield* auth.verifyAccount.pipe(Effect.result);
          if (outcome._tag === "Success") return;
          if (outcome.failure._tag === "SignedOutError") return;
          yield* Effect.sleep(AuthClient.VERIFY_ACCOUNT_AGAIN_EVERY);
        }
      }),
    );
    const initialFrame = Option.isSome(environmentSwitcher)
      ? ((yield* shownFrame(environmentSwitcher.value))?.tone ?? null)
      : null;
    nativeChatOptions = Option.some({
      preloadPath: path.join(appPath, "dist-electron", "chat-preload.cjs"),
      relay,
      startInChat,
      requestChat: requestNativeChat,
      initialFrame,
      // The Launchpad of the chosen/first Environment; Overview never loads in the right panel.
      panelPage: () =>
        Effect.runPromiseWith(panelServices)(
          ChatCatalogSession.panelPage(catalog, environmentSwitcher, panelSessions),
        ),
      panelFailed: () =>
        Effect.runForkWith(panelServices)(
          Effect.logWarning("The right panel's page could not be had"),
        ),
    });
    yield* releasing("Native Chat");
  }
  // The unified main window's top bar bridge: always active (round 7.3); switcher and 0248 frame
  // populate only when Native Chat is enabled and mounted.
  const shellBridge = yield* ShellBridge.serve({
    ...(Option.isSome(environmentSwitcher) ? { switcher: environmentSwitcher.value } : {}),
    frame: Option.match(environmentSwitcher, {
      onNone: () => Effect.succeed(null),
      onSome: (switcher) =>
        Effect.suspend(() =>
          Option.isSome(windowControls) && windowControls.value.chatMounted()
            ? shownFrame(switcher)
            : Effect.succeed(null),
        ),
    }),
    panelState: () =>
      Option.match(windowControls, {
        onNone: () => ({ open: false as const }),
        onSome: (controls) => controls.panelState(),
      }),
    togglePanel: () => Option.map(windowControls, (controls) => controls.togglePanel()),
    bubbleRoom: (senderId) =>
      Option.match(windowControls, {
        onNone: () => undefined,
        onSome: (controls) => controls.bubbleRoom(senderId),
      }),
    onBubble: (senderId, height) => {
      if (Option.isSome(windowControls)) windowControls.value.setBubble(senderId, height);
    },
    download: () =>
      Option.match(windowControls, {
        onNone: () => undefined,
        onSome: (controls) => controls.download(),
      }),
    onBack: () => {
      if (Option.isSome(windowControls)) windowControls.value.goBack();
    },
    onForward: () => {
      if (Option.isSome(windowControls)) windowControls.value.goForward();
    },
    onReload: () => {
      if (Option.isSome(windowControls)) windowControls.value.reloadPage();
    },
    onShowDownload: () => {
      if (Option.isSome(windowControls)) windowControls.value.showDownload();
    },
  });
  yield* releasing("the shell bridge");
  // Refreshing the frame or dialog must never open a replacement panel.
  if (Option.isSome(environmentSwitcher) && Option.isSome(chatCatalog)) {
    const switcher = environmentSwitcher.value;
    const catalog = chatCatalog.value;
    const follow = () =>
      Effect.runForkWith(panelServices)(
        Effect.all([shownFrame(switcher), switcher.state]).pipe(
          Effect.map(([frame, state]) => {
            Option.map(windowControls, (controls) => {
              controls.setFrame(frame?.tone ?? null);
              // The switcher's dialog takes the keys while it is open (UnifiedWindow.switcherShown).
              controls.switcherShown(state.dialog._tag === "Open");
            });
          }),
        ),
      );
    follow();
    yield* Effect.acquireRelease(
      Effect.sync(() => switcher.onChange(follow)),
      (stop) => Effect.sync(stop),
    );
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        catalog.onChange(() => {
          follow();
          shellBridge.changed();
        }),
      ),
      (stop) => Effect.sync(stop),
    );
    yield* releasing("the Chat selection listeners");
  }
  // The app ends only when it quits: Quit in the tray, Cmd+Q on a Mac, a session that ends, or
  // opening the window failing. Closing the window hides it (Lifecycle.closeStep), so the app and
  // Agent Desktop run on.
  const endByLastWindow = endProgram("window-all-closed");
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      // Only a window that is truly gone gets here; the app then has nothing to show.
      Electron.app.on("window-all-closed", endByLastWindow);
    }),
    () => Effect.sync(() => Electron.app.off("window-all-closed", endByLastWindow)),
  );
  yield* releasing("the last window's end");
  yield* hooks.startGate;
  // Every quit while the program runs goes through its end (Lifecycle.beforeQuitStep): a
  // downloaded update installs first (on Windows at the next start instead), a quit while an install
  // waits for the computer joins it (Updates.quitDecision), and the helpers stop before the app quits. The install quits the app
  // once its installer started.
  const services = yield* Effect.context<never>();
  // A Chromium process other than a page's renderer that ended, such as the GPU process, which
  // could leave the window unpainted: only its type, reason and exit code go to the log.
  const childGone = (_event: Electron.Event, details: Electron.Details) => {
    const entry = ChildProcessGone.logEntry(details);
    if (entry !== undefined)
      Effect.runForkWith(services)(Effect.logError("child process gone", entry));
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => Electron.app.on("child-process-gone", childGone)),
    () => Effect.sync(() => Electron.app.off("child-process-gone", childGone)),
  );
  yield* releasing("the child processes' watch");
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const beforeQuit = (event: Electron.Event) => {
        quitting = true;
        // Quit means quit: no restart that waits or comes later starts the app again.
        restartGate.quit();
        event.preventDefault();
        if (holdForQuit) {
          endProgram("before-quit")();
          return;
        }
        const step = Lifecycle.beforeQuitStep(
          Updates.quitDecision(
            updates.current().state.phase,
            Effect.runSyncWith(services)(deviceActivity.reachable),
            updates.quitLeavesUpdate(),
          ),
        );
        hooks.quitStep(`before-quit ${step}`);
        if (step === "end-program") {
          endProgram("before-quit")();
          return;
        }
        // An install that does not start (the channel changed meanwhile) lets the quit through.
        if (step === "install") {
          Effect.runForkWith(services)(
            updates.installOnQuit.pipe(
              Effect.flatMap((installed) =>
                installed ? Effect.void : Effect.sync(() => Electron.app.quit()),
              ),
            ),
          );
        }
      };
      Electron.app.on("before-quit", beforeQuit);
      ownQuitReady = true;
      return beforeQuit;
    }),
    // A quit while the app ends is held again: the helpers are stopping.
    (beforeQuit) =>
      Effect.sync(() => {
        ownQuitReady = false;
        Electron.app.off("before-quit", beforeQuit);
      }),
  );
  yield* releasing("the before-quit listener");
  // A quit held while the app started goes its own way now.
  if (quitWasHeld) Electron.app.quit();
  // The icon in the notification area keeps the app reachable while its window is hidden; a Mac
  // keeps it in the Dock instead.
  const text = messages[localeOf(Electron.app.getLocale())];
  if (Lifecycle.keepsRunningInTray(platform)) {
    yield* Tray.serve({
      text: text.tray,
      show: showWindow,
      showStatus: () => setStatusShown(true),
      checkUpdates,
      agentDesktop: openAgentDesktop,
      stopAgent: () => Effect.runForkWith(services)(Effect.ignore(deviceControls.stop)),
      quit: () => Electron.app.quit(),
      agentWorking: () => workingAgent(deviceControls.current()) !== null,
      readyVersion: () => AppMenu.readyVersion(updates.current().state),
      changes: (listener) => {
        const stopDevice = deviceControls.subscribe(listener);
        updateListeners.add(listener);
        return () => {
          stopDevice();
          updateListeners.delete(listener);
        };
      },
      menuBuilt: hooks.trayMenu,
      // Packaged under resources/icons (electron-builder.yml), in development from build/.
      iconPath: Electron.app.isPackaged
        ? path.join(process.resourcesPath, "icons", "icon.png")
        : path.join(appPath, "build", "icon.png"),
      iconShown: hooks.trayIcon,
    });
  } else {
    yield* Tray.serveMenuBar({
      text: text.tray,
      show: showWindow,
      stopAgent: () => Effect.runForkWith(services)(Effect.ignore(deviceControls.stop)),
      agentWorking: () => workingAgent(deviceControls.current()) !== null,
      changes: (listener) => deviceControls.subscribe(listener),
      menuBuilt: hooks.trayMenu,
      // Packaged under resources/icons (electron-builder.yml), in development from build/.
      iconPath: Electron.app.isPackaged
        ? path.join(process.resourcesPath, "icons", "trayTemplate.png")
        : path.join(appPath, "build", "trayTemplate.png"),
      iconShown: hooks.trayIcon,
    });
  }
  yield* releasing("the tray or menu bar");
  // The window's menu in the app's language instead of Electron's English default (AppMenu.ts).
  refreshMenu = () => {
    menuReadyVersion = AppMenu.readyVersion(updates.current().state);
    Electron.Menu.setApplicationMenu(
      Electron.Menu.buildFromTemplate(
        AppMenu.menuTemplate({
          text: text.menu,
          appName: identity.displayName,
          platform,
          statusShown,
          ...(Option.isSome(windowControls)
            ? windowControls.value.history()
            : { canGoBack: false, canGoForward: false }),
          readyVersion: menuReadyVersion,
          actions: {
            toggleStatus: () => setStatusShown(!statusShown),
            openAgentDesktop,
            ...(nativeChatEnabled
              ? {
                  openNativeChat,
                  toggleRightPanel: () =>
                    Option.map(windowControls, (controls) => controls.togglePanel()),
                }
              : {}),
            reloadPage: () => {
              if (Option.isSome(windowControls)) windowControls.value.reloadPage();
            },
            goBack: () => {
              if (Option.isSome(windowControls)) windowControls.value.goBack();
            },
            goForward: () => {
              if (Option.isSome(windowControls)) windowControls.value.goForward();
            },
            about: () => {
              void Electron.dialog.showMessageBox({
                type: "info",
                title: text.menu.about,
                message: identity.displayName,
                detail: AppMenu.aboutDetail(text.menu, Electron.app.getVersion(), platform),
              });
            },
            checkUpdates,
          },
        }) as unknown as Array<Electron.MenuItemConstructorOptions>,
      ),
    );
    // On Windows and Linux that set the menu on the Agent Desktop window too, which has none.
    if (Option.isSome(devicePanel)) devicePanel.value.removeMenu();
  };
  refreshMenu();
  yield* WindowIpc.serve({
    setStatusShown,
    statusText: () =>
      Effect.map(DateTime.now, (now) =>
        statusText({
          appName: identity.displayName,
          platform,
          logFile: logFileShown,
          status: status(),
          device: deviceControls.current(),
          at: DateTime.formatIso(now),
        }),
      ),
    signInAddress: tailnets.signInAddress,
    // Only addresses the app kept, each on its own tailnet's control server (Tailnet.isSafeLoginUrl).
    openSignIn: (tailnet) =>
      Effect.sync(() => {
        const address = tailnets.signInAddress(tailnet);
        if (Option.isSome(address)) hooks.observer.openExternally(address.value);
      }),
    dismissUpdateWaits: Effect.sync(() => {
      updateWaits = null;
      broadcastStatus();
    }).pipe(Effect.andThen(updates.markNoticed)),
    // The strip reports when its label or bubble showed the update that did not install (StripLabel);
    // only a main window the person can see counts.
    updateWaitsShown: Effect.suspend(() =>
      updateWaits !== null &&
      Option.isSome(mainWindow) &&
      !mainWindow.value.isDestroyed() &&
      mainWindow.value.isVisible() &&
      !mainWindow.value.isMinimized()
        ? updates.markNoticed.pipe(Effect.as(true))
        : Effect.succeed(false),
    ),
    networkHelp: Effect.promise(async () => {
      const options = {
        type: "info" as const,
        title: identity.displayName,
        ...networkHelpOf(status(), text),
      };
      if (Option.isSome(mainWindow) && !mainWindow.value.isDestroyed()) {
        await Electron.dialog.showMessageBox(mainWindow.value, options);
      } else await Electron.dialog.showMessageBox(options);
    }),
    retryPage: () =>
      Effect.promise(() =>
        Option.isSome(windowControls) ? windowControls.value.retryPage() : Promise.resolve(),
      ),
    firstPage: () =>
      Effect.promise(() =>
        Option.isSome(windowControls) ? windowControls.value.firstPage() : Promise.resolve(),
      ),
  });
  yield* releasing("the window IPC");
  // An agent holds the computer, or may (the helper was lost and nothing confirmed that its work
  // ended): the window stays in view, with the strip's label and Stop (docs/adr/0006).
  agentWorksNow = () => deviceControls.current().agent !== null;
  // The network setting written while the app runs starts it again, so the person restarts
  // nothing (SettingWatch, #81); the new start shows the window, even after one with --hidden.
  if (Option.isSome(joining.setting)) {
    yield* SettingWatch.watch({
      atStart: joining.setting.value,
      read: settingNowOn(platform, identity.macUserDefaultsDomain),
      agentWorks: () => agentWorksNow(),
      startAgain: Effect.suspend(() =>
        restartRequested
          ? Effect.void
          : hooks.notice(text.networkFound).pipe(Effect.andThen(restartOnce(argsWithoutHidden()))),
      ),
    });
    yield* releasing("the network setting watch");
  }
  let agentBefore: DeviceStatus["agent"] = null;
  // The strip's label with Stop says that an agent works; the status column never opens for it. A helper lost
  // unconfirmed has no bar, so on entering that state, also in the middle of an agent's work, its
  // warning shows in the Agent Desktop window instead.
  const showWhileAgentWorks = () => {
    const agent = deviceControls.current().agent;
    if (agent === "unknown" && agentBefore !== "unknown") {
      showWindow();
      openAgentDesktop();
    } else if (agent !== null) keepWindowInView();
    agentBefore = agent;
  };
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      deviceControls.subscribe(() => {
        showWhileAgentWorks();
        if (Option.isSome(windowControls)) windowControls.value.relayout();
      }),
    ),
    (stop) => Effect.sync(stop),
  );
  yield* releasing("the window subscription");
  // The helper may have been lost, or an agent may work, before this subscription.
  showWhileAgentWorks();
  // And every second, as the system does not report every way a window hides (a Mac reports no
  // programmatic hide), so a window minimized or hidden during the work shows again.
  yield* Effect.sync(keepWindowInView).pipe(
    Effect.repeat(Schedule.spaced("1 second")),
    Effect.forkScoped,
  );
  yield* releasing("the window visibility check");
  const hiddenNotice = yield* Lifecycle.noticeOnce(
    path.join(Electron.app.getPath("userData"), "tray.json"),
    hooks.notice(text.tray.hiddenNotice),
  );
  const downloadsFolder = Option.getOrUndefined(hooks.downloads);
  yield* Lifecycle.runUntilQuit(
    UnifiedWindow.open({
      ...(hooks.fixtures ? { quitStep: hooks.quitStep } : {}),
      preloadPath: path.join(appPath, "dist-electron", "preload.cjs"),
      title: identity.displayName,
      status,
      remoteUrl: yield* remoteUrlOf(hooks.remoteUrl),
      ...(Option.isSome(nativeChatOptions) ? { nativeChat: nativeChatOptions.value } : {}),
      ...(downloadsFolder === undefined
        ? {}
        : { downloadPath: (name: string) => path.join(downloadsFolder, name) }),
      ...(hooks.revealFile === undefined ? {} : { revealFile: hooks.revealFile }),
      ...Option.match(hooks.navigationStallAfter, {
        onNone: () => ({}),
        onSome: (millis) => ({ navigationStallAfter: Duration.millis(millis) }),
      }),
      whenReachable: tailnets.whenReachable,
      historyChanged: () => refreshMenu(),
      pageShown: onRemotePageShown,
      pageOutcome: onPageOutcome,
      networkMissing: isNetworkMissing,
      servingTailnet,
      servedByTailnet,
      topbarCreated: (contents) => shellBridge.registerTopbar(contents),
      shellChanged: () => shellBridge.changed(),
      created: (window) => {
        mainWindow = Option.some(window);
        window.once("show", () => {
          mainShown = true;
        });
        window.on("minimize", keepWindowInView);
        window.on("hide", keepWindowInView);
        if (agentDesktopWanted) {
          agentDesktopWanted = false;
          openAgentDesktop();
        }
      },
      labelShown: () => stripLabelOf(deviceControls.current(), status()) !== "none",
      showOnLoad: () => showWanted,
      closeStep: () => Lifecycle.closeStep(quitting, agentWorksNow()),
      hidden: () => {
        showWanted = false;
        if (Lifecycle.keepsRunningInTray(platform)) Effect.runForkWith(services)(hiddenNotice);
      },
      sessionEnds: () => Electron.app.quit(),
      statusShown: () => statusShown,
      statusLayoutChanged: (fullWidth) => {
        statusFullWidth = fullWidth;
        broadcastStatus();
      },
      controls: (controls) => {
        windowControls = Option.some(controls);
        if (Option.isSome(chatLifecycle)) {
          Effect.runForkWith(panelServices)(chatLifecycle.value.windowReady);
        }
        if (nativeChatWanted) {
          nativeChatWanted = false;
          openNativeChat();
        }
      },
    }),
    quitRequested,
    holdForQuit !== undefined,
  );
  // A downloaded update installs when the app ends, or the install a quit started finishes first.
  // The switches stop before anything else ends, with no notice.
  hooks.quitStep("program left its run");
  quitting = true;
  restartGate.quit();
  // A displaced selection or an interrupted owner may leave helpers running.
  // Reserve the computer for cleanup only. Never select another update here.
  if (holdForQuit && helpersScope.state._tag !== "Closed") yield* holdForQuit;
  yield* switches.appEnds;
  hooks.quitStep("switches ended");
  if (holdForQuit) yield* Scope.close(helpersScope, Exit.void);
  else yield* updates.installOnQuit;
  hooks.quitStep("finalizers start");
});

if (Option.isSome(startup)) {
  NodeRuntime.runMain(
    program(startup.value.identity, startup.value.packageJson).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.ensuring(Effect.sync(() => Electron.app.quit())),
    ),
  );
}
