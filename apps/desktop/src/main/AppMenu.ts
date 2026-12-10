import type { UpdateState } from "../shared/bridge.ts";
import type { MenuText } from "../ui/messages.ts";
import { channelOfVersion } from "./UpdateChannel.ts";

// The window's menu instead of Electron's English default (File, Edit, View, Window): editing for
// the pages, the app's status column and Agent Desktop under View, and Help. A Mac also gets the
// app's own menu first, where its system puts About and Quit.

export interface AppMenuActions {
  readonly toggleStatus: () => void;
  readonly openAgentDesktop: () => void;
  // Present only when the feature-flagged Native Chat window is enabled.
  readonly openNativeChat?: () => void;
  // The unified window's right panel, with Native Chat's flag.
  readonly toggleRightPanel?: () => void;
  readonly reloadPage: () => void;
  // Back and Forward in the page's history (the coordinator's request after the first installation
  // by a person, 2026-11-20): functions at hand before the window gets buttons of its own (#82).
  readonly goBack: () => void;
  readonly goForward: () => void;
  // The window's tabs (#82): their keys act in the views (Tabs.tabKeyOf), the menu shows them.
  readonly newTab: () => void;
  readonly closeTab: () => void;
  readonly nextTab: () => void;
  readonly previousTab: () => void;
  // The tab in front one place left or right in the strip.
  readonly moveTabLeft: () => void;
  readonly moveTabRight: () => void;
  readonly about: () => void;
  // Looks for an update now and shows the app's status at Updates, or installs the ready one.
  readonly checkUpdates: () => void;
}

// Electron.MenuItemConstructorOptions, kept free of Electron so tests can read it.
export interface MenuItem {
  readonly label?: string;
  readonly role?: "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll" | "quit" | "about";
  readonly type?: "separator" | "checkbox";
  readonly checked?: boolean;
  readonly enabled?: boolean;
  readonly accelerator?: string;
  // Shown but not registered: the views catch the key themselves.
  readonly registerAccelerator?: boolean;
  readonly click?: () => void;
  readonly submenu?: ReadonlyArray<MenuItem>;
}

// The accelerator of the status column: Ctrl+Shift+D (Cmd+Shift+D on a Mac), D for diagnostics.
const STATUS_ACCELERATOR = "CmdOrCtrl+Shift+D";

// The version a ready update installs, which the menu offers instead of a check.
export const readyVersion = (state: UpdateState): string | null =>
  state.phase === "ready" ? state.version : null;

// The About box's text: the whole version, and for a nightly the word that it is one.
export const aboutDetail = (text: MenuText, version: string, platform: string): string => {
  // STATUS_ACCELERATOR as the person presses it: Cmd on a Mac, Ctrl elsewhere.
  const statusKey = platform === "darwin" ? "Cmd+Shift+D" : "Ctrl+Shift+D";
  const detail = text.aboutDetail.replace("{version}", version).replace("{statusKey}", statusKey);
  if (channelOfVersion(version) !== "nightly") return detail;
  const end = detail.indexOf(". ") + 1;
  return end === 0
    ? `${detail} ${text.aboutNightly}`
    : `${detail.slice(0, end)} ${text.aboutNightly}${detail.slice(end)}`;
};

export const menuTemplate = (options: {
  readonly text: MenuText;
  readonly appName: string;
  readonly platform: string;
  readonly statusShown: boolean;
  // Whether the page has somewhere to go back or forward to.
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  // Whether the window has tabs: it has them once it shows a page.
  readonly tabsOpen: boolean;
  // The version of the update that is ready to install, if one is.
  readonly readyVersion: string | null;
  readonly actions: AppMenuActions;
}): ReadonlyArray<MenuItem> => {
  const { text, actions } = options;
  const separator: MenuItem = { type: "separator" };
  const mac = options.platform === "darwin";
  const updates: MenuItem = {
    label:
      options.readyVersion === null
        ? text.checkUpdates
        : text.restartToUpdate.replace("{version}", options.readyVersion),
    click: actions.checkUpdates,
  };
  return [
    ...(mac
      ? [
          {
            label: options.appName,
            submenu: [
              { label: text.about, click: actions.about },
              updates,
              separator,
              // No Hide: the window never hides while an agent works (docs/adr/0006).
              { role: "quit" as const, label: text.quit },
            ],
          },
        ]
      : []),
    {
      label: text.edit,
      submenu: [
        { role: "undo", label: text.undo },
        { role: "redo", label: text.redo },
        separator,
        { role: "cut", label: text.cut },
        { role: "copy", label: text.copy },
        { role: "paste", label: text.paste },
        { role: "selectAll", label: text.selectAll },
      ],
    },
    {
      label: text.view,
      submenu: [
        {
          label: text.status,
          type: "checkbox",
          checked: options.statusShown,
          accelerator: STATUS_ACCELERATOR,
          click: actions.toggleStatus,
        },
        { label: text.agentDesktop, click: actions.openAgentDesktop },
        ...(actions.openNativeChat === undefined
          ? []
          : [{ label: text.nativeChat, click: actions.openNativeChat }]),
        ...(actions.toggleRightPanel === undefined
          ? []
          : [{ label: text.rightPanel, click: actions.toggleRightPanel }]),
        separator,
        {
          label: text.back,
          accelerator: mac ? "Cmd+[" : "Alt+Left",
          enabled: options.canGoBack,
          click: actions.goBack,
        },
        {
          label: text.forward,
          accelerator: mac ? "Cmd+]" : "Alt+Right",
          enabled: options.canGoForward,
          click: actions.goForward,
        },
        // F5 as well: MainWindow catches it in the views, since an item has one accelerator.
        { label: text.reload, accelerator: "CmdOrCtrl+R", click: actions.reloadPage },
        ...(options.tabsOpen
          ? [
              separator,
              {
                label: text.newTab,
                accelerator: "CmdOrCtrl+T",
                registerAccelerator: false,
                click: actions.newTab,
              },
              {
                label: text.closeTab,
                accelerator: "CmdOrCtrl+W",
                registerAccelerator: false,
                click: actions.closeTab,
              },
              {
                label: text.nextTab,
                accelerator: "Ctrl+Tab",
                registerAccelerator: false,
                click: actions.nextTab,
              },
              {
                label: text.previousTab,
                accelerator: "Ctrl+Shift+Tab",
                registerAccelerator: false,
                click: actions.previousTab,
              },
              {
                label: text.moveTabLeft,
                accelerator: "Ctrl+Shift+PageUp",
                registerAccelerator: false,
                click: actions.moveTabLeft,
              },
              {
                label: text.moveTabRight,
                accelerator: "Ctrl+Shift+PageDown",
                registerAccelerator: false,
                click: actions.moveTabRight,
              },
            ]
          : []),
      ],
    },
    ...(mac
      ? []
      : [{ label: text.help, submenu: [{ label: text.about, click: actions.about }, updates] }]),
  ];
};
