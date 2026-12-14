import * as Electron from "electron";

// Isolated `persist:lazurio-chat` preload (Varianta C+): exposes ONLY `window.lazurioDesktopHost`
// (`lazurio.remote-desktop-bridge.v2`) with exactly 5 sender-authorized IPC channels and zero
// tokens, keys, or WS tickets (`window.lazurio` and `window.lazurioChat` are absent). The last two
// carry only a listed Environment's id: Chat's open thread's, and the one the app asks it to open.

const CHAT_ENVIRONMENTS_CHANNEL = "lazurio:chat-environments";
const CHAT_SOCKET_OPEN_CHANNEL = "lazurio:chat-socket-open";
const CHAT_OPEN_EXTERNAL_CHANNEL = "lazurio:chat-open-external";
const CHAT_ACTIVE_ENVIRONMENT_CHANNEL = "lazurio:chat-active-environment";
const CHAT_OPEN_ENVIRONMENT_CHANNEL = "lazurio:chat-open-environment";

interface HostedEnvironmentSummary {
  readonly environmentId: string;
  readonly label: string;
  readonly organization?: string;
}

interface HostSocketRequest {
  readonly environmentId: string;
  readonly pathAndQuery: string;
}

interface HostSocketCallbacks {
  readonly onOpen: () => void;
  readonly onMessage: (data: string | ArrayBuffer) => void;
  readonly onError: (message: string) => void;
  readonly onClose: (event: {
    readonly code: number;
    readonly reason: string;
    readonly wasClean: boolean;
  }) => void;
}

interface HostSocketHandle {
  readonly send: (data: string | Uint8Array) => void;
  readonly close: (code?: number, reason?: string) => void;
}

const noopUnsubscribe = (): (() => void) => () => {};

const toTransferableBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
};

const openEnvironmentSocket = (
  request: HostSocketRequest,
  callbacks: HostSocketCallbacks,
): HostSocketHandle => {
  const channel = new MessageChannel();
  const port = channel.port1;
  let closed = false;

  const closeLocalPort = () => {
    if (closed) return;
    closed = true;
    port.onmessage = null;
    port.close();
  };

  port.onmessage = (event: MessageEvent<unknown>) => {
    const payload = event.data;
    if (typeof payload !== "object" || payload === null) return;
    const frame = payload as {
      readonly type?: unknown;
      readonly data?: unknown;
      readonly message?: unknown;
      readonly code?: unknown;
      readonly reason?: unknown;
      readonly wasClean?: unknown;
    };
    switch (frame.type) {
      case "open":
        callbacks.onOpen();
        return;
      case "text":
        if (typeof frame.data === "string") {
          callbacks.onMessage(frame.data);
        }
        return;
      case "binary":
        if (frame.data instanceof ArrayBuffer) {
          callbacks.onMessage(frame.data);
        } else if (frame.data instanceof Uint8Array) {
          callbacks.onMessage(toTransferableBuffer(frame.data));
        }
        return;
      case "error":
        callbacks.onError(typeof frame.message === "string" ? frame.message : "Host socket error");
        return;
      case "close":
        closeLocalPort();
        callbacks.onClose({
          code: typeof frame.code === "number" ? frame.code : 1006,
          reason: typeof frame.reason === "string" ? frame.reason : "",
          wasClean: frame.wasClean === true,
        });
        return;
      default:
        return;
    }
  };
  port.start();

  Electron.ipcRenderer.postMessage(
    CHAT_SOCKET_OPEN_CHANNEL,
    {
      environmentId: request.environmentId,
      pathAndQuery: request.pathAndQuery,
    },
    [channel.port2],
  );

  return {
    send: (data) => {
      if (closed) return;
      if (typeof data === "string") {
        port.postMessage({ type: "text", data });
        return;
      }
      const buffer = toTransferableBuffer(data);
      port.postMessage({ type: "binary", data: buffer }, [buffer]);
    },
    close: (code, reason) => {
      if (closed) return;
      port.postMessage({ type: "close", code, reason });
      closeLocalPort();
    },
  };
};

type OpenOrder =
  | { readonly kind: "prepare"; readonly requestId: number; readonly environmentId: string }
  | { readonly kind: "cancel"; readonly requestId: number }
  | { readonly kind: "commit"; readonly requestId: number };
interface OpenAnswer {
  readonly kind: "ready" | "opened" | "cancelled" | "failed";
  readonly requestId: number;
}
const isRequestId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const isAnswerKind = (value: unknown): value is OpenAnswer["kind"] =>
  value === "ready" || value === "opened" || value === "cancelled" || value === "failed";
// Only the three orders, a request id and, for prepare, an Environment id: nothing else passes.
const openOrderOf = (value: unknown): OpenOrder | null => {
  if (typeof value !== "object" || value === null) return null;
  const { kind, requestId, environmentId } = value as Record<string, unknown>;
  if (!isRequestId(requestId)) return null;
  if (kind === "cancel" || kind === "commit") return { kind, requestId };
  if (kind === "prepare" && typeof environmentId === "string" && environmentId.length > 0) {
    return { kind, requestId, environmentId };
  }
  return null;
};

const desktopHost = Object.freeze({
  contractVersion: "lazurio.remote-desktop-bridge.v2" as const,
  getAppBranding: () => null,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Electron sandbox preload has no Effect HostProcess runtime.
  getClientPlatform: () => process.platform,
  getSystemLocale: () => navigator.language || null,
  getPreferredSystemLanguages: () => [...navigator.languages],
  getClientSettings: () => Promise.resolve(null),
  setClientSettings: () => Promise.resolve(),
  getConnectionCatalog: () => Promise.resolve(null),
  setConnectionCatalog: () => Promise.resolve(false),
  openExternal: (url: string): Promise<boolean> =>
    Electron.ipcRenderer.invoke(CHAT_OPEN_EXTERNAL_CHANNEL, { url }) as Promise<boolean>,
  revealWindow: () => Promise.resolve(),
  setNotificationBadge: () => Promise.resolve(),
  onNotificationBadgeClear: noopUnsubscribe,
  getWindowFullscreenState: () => false,
  onWindowFullscreenStateChange: noopUnsubscribe,
  getWindowZoomFactor: () => Electron.webFrame.getZoomFactor(),
  getHostedEnvironments: (): Promise<readonly HostedEnvironmentSummary[]> =>
    Electron.ipcRenderer.invoke(CHAT_ENVIRONMENTS_CHANNEL) as Promise<
      readonly HostedEnvironmentSummary[]
    >,
  onHostedEnvironmentsChange: (
    listener: (environments: readonly HostedEnvironmentSummary[]) => void,
  ): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, environments: unknown) => {
      if (Array.isArray(environments)) {
        listener(environments as readonly HostedEnvironmentSummary[]);
      }
    };
    Electron.ipcRenderer.on(CHAT_ENVIRONMENTS_CHANNEL, handler);
    return () => {
      Electron.ipcRenderer.off(CHAT_ENVIRONMENTS_CHANNEL, handler);
    };
  },
  openEnvironmentSocket,
  // Optional hooks of bridge v2 (Lazurio/t3code#361): Chat reports its open thread's Environment.
  // The open contract (v2-boundary §4) adds numbered orders and Chat's answers, on the same two
  // channels; an order is an object, which Chat before it drops. The main process checks both.
  reportActiveEnvironment: (environmentId: string | null): void => {
    Electron.ipcRenderer.send(CHAT_ACTIVE_ENVIRONMENT_CHANNEL, {
      environmentId: typeof environmentId === "string" ? environmentId : null,
    });
  },
  onOpenEnvironmentRequest: (listener: (order: OpenOrder) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, order: unknown) => {
      const decoded = openOrderOf(order);
      if (decoded !== null) listener(decoded);
    };
    Electron.ipcRenderer.on(CHAT_OPEN_ENVIRONMENT_CHANNEL, handler);
    return () => {
      Electron.ipcRenderer.off(CHAT_OPEN_ENVIRONMENT_CHANNEL, handler);
    };
  },
  answerOpenEnvironmentRequest: (answer: OpenAnswer): void => {
    const kind = (answer as { readonly kind?: unknown } | null)?.kind;
    const requestId = (answer as { readonly requestId?: unknown } | null)?.requestId;
    if (!isAnswerKind(kind) || !isRequestId(requestId)) return;
    Electron.ipcRenderer.send(CHAT_ACTIVE_ENVIRONMENT_CHANNEL, { kind, requestId });
  },
});

Electron.contextBridge.exposeInMainWorld("lazurioDesktopHost", desktopHost);
