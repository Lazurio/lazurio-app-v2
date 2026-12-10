import * as Electron from "electron";

import {
  DEVICE_ADD_ENVIRONMENT_CHANNEL,
  DEVICE_ANSWER_PERMISSION_GUIDE_CHANNEL,
  DEVICE_ASK_SCREEN_RECORDING_CHANNEL,
  DEVICE_CHECK_SCREEN_CAPTURE_CHANNEL,
  DEVICE_OPEN_PERMISSION_SETTINGS_CHANNEL,
  DEVICE_OPEN_WINDOW_CHANNEL,
  DEVICE_REMOVE_ENVIRONMENT_CHANNEL,
  DEVICE_RESTART_APP_CHANNEL,
  DEVICE_SET_SWITCH_CHANNEL,
  DEVICE_SIGN_OUT_CHANNEL,
  DEVICE_STATE_CHANGED_CHANNEL,
  DEVICE_STATE_CHANNEL,
  DEVICE_STOP_CHANNEL,
  INSTALL_UPDATE_CHANNEL,
  COPY_STATUS_CHANNEL,
  NETWORK_HELP_CHANNEL,
  DISMISS_UPDATE_WAITS_CHANNEL,
  UPDATE_WAITS_SHOWN_CHANNEL,
  COPY_TAILNET_SIGN_IN_CHANNEL,
  OPEN_TAILNET_SIGN_IN_CHANNEL,
  RETRY_PAGE_CHANNEL,
  FIRST_PAGE_CHANNEL,
  SET_UPDATE_CHANNEL_CHANNEL,
  STATUS_PANEL_CHANNEL,
  SIGN_IN_CHANNEL,
  SIGN_IN_ELSEWHERE_CHANNEL,
  FINISH_SIGN_IN_ELSEWHERE_CHANNEL,
  DISMISS_OTHER_ACCOUNT_CHANNEL,
  COPY_SIGN_IN_CHANNEL,
  SIGN_OUT_CHANNEL,
  SHOW_UPDATES_CHANNEL,
  STATUS_CHANGED_CHANNEL,
  STATUS_CHANNEL,
  SHELL_COMMAND_CHANNEL,
  SHELL_STATE_CHANGED_CHANNEL,
  SHELL_STATE_CHANNEL,
  TAB_COMMAND_CHANNEL,
  TABS_CHANGED_CHANNEL,
  TABS_CHANNEL,
  type AppStatus,
  type DeviceStatus,
  type LazurioBridge,
  type ShellView,
  type TabsView,
} from "../shared/bridge.ts";

// Only the app's local windows get this preload. It exposes the bridge and nothing else: no
// ipcRenderer, no Node, no Electron object.

const bridge: LazurioBridge = {
  status: () => Electron.ipcRenderer.invoke(STATUS_CHANNEL) as Promise<AppStatus>,
  onStatus: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, status: AppStatus) => listener(status);
    Electron.ipcRenderer.on(STATUS_CHANGED_CHANNEL, receive);
    return () => {
      Electron.ipcRenderer.removeListener(STATUS_CHANGED_CHANNEL, receive);
    };
  },
  onShowUpdates: (listener) => {
    const receive = () => listener();
    Electron.ipcRenderer.on(SHOW_UPDATES_CHANNEL, receive);
    return () => {
      Electron.ipcRenderer.removeListener(SHOW_UPDATES_CHANNEL, receive);
    };
  },
  setUpdateChannel: async (channel) => {
    await Electron.ipcRenderer.invoke(SET_UPDATE_CHANNEL_CHANNEL, channel);
  },
  installUpdate: async () => {
    await Electron.ipcRenderer.invoke(INSTALL_UPDATE_CHANNEL);
  },
  setStatusPanel: async (shown) => {
    await Electron.ipcRenderer.invoke(STATUS_PANEL_CHANNEL, shown);
  },
  copyStatus: async () => {
    await Electron.ipcRenderer.invoke(COPY_STATUS_CHANNEL);
  },
  showNetworkHelp: async () => {
    await Electron.ipcRenderer.invoke(NETWORK_HELP_CHANNEL);
  },
  dismissUpdateWaits: async () => {
    await Electron.ipcRenderer.invoke(DISMISS_UPDATE_WAITS_CHANNEL);
  },
  updateWaitsShown: async () =>
    (await Electron.ipcRenderer.invoke(UPDATE_WAITS_SHOWN_CHANNEL)) === true,
  copyTailnetSignIn: async (tailnet) => {
    await Electron.ipcRenderer.invoke(COPY_TAILNET_SIGN_IN_CHANNEL, tailnet);
  },
  openTailnetSignIn: async (tailnet) => {
    await Electron.ipcRenderer.invoke(OPEN_TAILNET_SIGN_IN_CHANNEL, tailnet);
  },
  retryPage: async () => {
    await Electron.ipcRenderer.invoke(RETRY_PAGE_CHANNEL);
  },
  firstPage: async () => {
    await Electron.ipcRenderer.invoke(FIRST_PAGE_CHANNEL);
  },
  signIn: async () => {
    await Electron.ipcRenderer.invoke(SIGN_IN_CHANNEL);
  },
  signInElsewhere: async () => {
    await Electron.ipcRenderer.invoke(SIGN_IN_ELSEWHERE_CHANNEL);
  },
  finishSignInElsewhere: async (address) => {
    await Electron.ipcRenderer.invoke(FINISH_SIGN_IN_ELSEWHERE_CHANNEL, address);
  },
  copySignIn: async () => {
    await Electron.ipcRenderer.invoke(COPY_SIGN_IN_CHANNEL);
  },
  dismissOtherAccount: async () => {
    await Electron.ipcRenderer.invoke(DISMISS_OTHER_ACCOUNT_CHANNEL);
  },
  signOut: async () => {
    await Electron.ipcRenderer.invoke(SIGN_OUT_CHANNEL);
  },
  device: {
    getState: () => Electron.ipcRenderer.invoke(DEVICE_STATE_CHANNEL) as Promise<DeviceStatus>,
    subscribe: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, status: DeviceStatus) => listener(status);
      Electron.ipcRenderer.on(DEVICE_STATE_CHANGED_CHANNEL, receive);
      return () => {
        Electron.ipcRenderer.removeListener(DEVICE_STATE_CHANGED_CHANNEL, receive);
      };
    },
    stop: async () => {
      await Electron.ipcRenderer.invoke(DEVICE_STOP_CHANNEL);
    },
    setSwitch: async (origin, on) => {
      await Electron.ipcRenderer.invoke(DEVICE_SET_SWITCH_CHANNEL, { origin, on });
    },
    addEnvironment: async (origin) => {
      await Electron.ipcRenderer.invoke(DEVICE_ADD_ENVIRONMENT_CHANNEL, origin);
    },
    removeEnvironment: async (origin) => {
      await Electron.ipcRenderer.invoke(DEVICE_REMOVE_ENVIRONMENT_CHANNEL, origin);
    },
    signOut: async () => {
      await Electron.ipcRenderer.invoke(DEVICE_SIGN_OUT_CHANNEL);
    },
    openWindow: async () => {
      await Electron.ipcRenderer.invoke(DEVICE_OPEN_WINDOW_CHANNEL);
    },
    openPermissionSettings: async (kind) => {
      await Electron.ipcRenderer.invoke(DEVICE_OPEN_PERMISSION_SETTINGS_CHANNEL, kind);
    },
    askScreenRecording: async () => {
      await Electron.ipcRenderer.invoke(DEVICE_ASK_SCREEN_RECORDING_CHANNEL);
    },
    checkScreenCapture: async () => {
      await Electron.ipcRenderer.invoke(DEVICE_CHECK_SCREEN_CAPTURE_CHANNEL);
    },
    answerPermissionGuide: async (answer) => {
      await Electron.ipcRenderer.invoke(DEVICE_ANSWER_PERMISSION_GUIDE_CHANNEL, answer);
    },
    restartApp: async () => {
      await Electron.ipcRenderer.invoke(DEVICE_RESTART_APP_CHANNEL);
    },
  },
  tabs: {
    getState: () => Electron.ipcRenderer.invoke(TABS_CHANNEL) as Promise<TabsView>,
    subscribe: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, view: TabsView) => listener(view);
      Electron.ipcRenderer.on(TABS_CHANGED_CHANNEL, receive);
      return () => {
        Electron.ipcRenderer.removeListener(TABS_CHANGED_CHANNEL, receive);
      };
    },
    command: async (command) => {
      await Electron.ipcRenderer.invoke(TAB_COMMAND_CHANNEL, command);
    },
  },
  shell: {
    getState: () => Electron.ipcRenderer.invoke(SHELL_STATE_CHANNEL) as Promise<ShellView>,
    subscribe: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, view: ShellView) => listener(view);
      Electron.ipcRenderer.on(SHELL_STATE_CHANGED_CHANNEL, receive);
      return () => {
        Electron.ipcRenderer.removeListener(SHELL_STATE_CHANGED_CHANNEL, receive);
      };
    },
    command: async (command) => {
      await Electron.ipcRenderer.invoke(SHELL_COMMAND_CHANNEL, command);
    },
  },
};

Electron.contextBridge.exposeInMainWorld("lazurio", bridge);
