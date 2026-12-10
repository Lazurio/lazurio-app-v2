import * as Electron from "electron";

// Isolated `persist:lazurio-chat` preload (Varianta M): exposes ONLY `window.lazurioDesktopHost`
// (`lazurio.remote-desktop-bridge.v1`) with zero IPC channels (`window.lazurio` and
// `window.lazurioChat` are absent) and fail-closed connection catalog (`null` / `false`).

const noopUnsubscribe = (): (() => void) => () => {};

const desktopHost = Object.freeze({
  contractVersion: "lazurio.remote-desktop-bridge.v1" as const,
  getAppBranding: () => null,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Electron sandbox preload has no Effect HostProcess runtime.
  getClientPlatform: () => process.platform,
  getSystemLocale: () => navigator.language || null,
  getPreferredSystemLanguages: () => [...navigator.languages],
  getClientSettings: () => Promise.resolve(null),
  setClientSettings: () => Promise.resolve(),
  getConnectionCatalog: () => Promise.resolve(null),
  setConnectionCatalog: () => Promise.resolve(false),
  openExternal: () => Promise.resolve(false),
  revealWindow: () => Promise.resolve(),
  setNotificationBadge: () => Promise.resolve(),
  onNotificationBadgeClear: noopUnsubscribe,
  getWindowFullscreenState: () => false,
  onWindowFullscreenStateChange: noopUnsubscribe,
  getWindowZoomFactor: () => Electron.webFrame.getZoomFactor(),
});

Electron.contextBridge.exposeInMainWorld("lazurioDesktopHost", desktopHost);
