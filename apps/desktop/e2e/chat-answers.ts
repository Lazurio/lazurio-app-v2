import type { ElectronApplication } from "playwright-core";

// Stands in for Chat's side of the open contract (v2-boundary §4), which the pinned Chat does not
// have: each order the main process sends a Chat page is answered at once from that page, through
// the real preload, as a Chat that opens every choice would answer it.
export const answerOpenOrders = (running: ElectronApplication) =>
  running.evaluate(({ webContents }) => {
    const [any] = webContents.getAllWebContents();
    if (any === undefined) throw new Error("no page to answer from");
    const prototype = Object.getPrototypeOf(any) as {
      send: (this: Electron.WebContents, channel: string, ...args: Array<unknown>) => void;
    };
    const send = prototype.send;
    prototype.send = function (this: Electron.WebContents, channel, ...args) {
      send.call(this, channel, ...args);
      if (channel !== "lazurio:chat-open-environment") return;
      const order = args[0] as { readonly kind: string; readonly requestId: number };
      const kind =
        order.kind === "prepare" ? "ready" : order.kind === "commit" ? "opened" : "cancelled";
      void this.executeJavaScript(
        `window.lazurioDesktopHost.answerOpenEnvironmentRequest(${JSON.stringify({
          kind,
          requestId: order.requestId,
        })})`,
      );
    };
  });
