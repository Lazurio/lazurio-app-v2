import type { Session } from "electron";

import type { NavigationObserver } from "../Hardening.ts";
import { localRequest } from "./Window.ts";

// The normal observer opens a system browser. A refused navigation here ends in this process.
export const previewObserver: NavigationObserver = {
  openExternally: () => {},
  refused: () => {},
};

interface PreviewSession {
  readonly webRequest: {
    onBeforeRequest(
      check: (
        request: { readonly url: string; readonly method: string; readonly resourceType: string },
        reply: (decision: { cancel: boolean }) => void,
      ) => void,
    ): void;
  };
  setPermissionCheckHandler(check: () => boolean): void;
  setPermissionRequestHandler(
    ask: (source: unknown, name: string, reply: (allow: boolean) => void) => void,
  ): void;
  on(event: "will-download", handler: (event: { preventDefault(): void }) => void): void;
}

// Install after any generic session setup, before creating either local view. A second
// onBeforeRequest listener replaces the first in Electron. Never use on a shared session.
export const restrictPreview = ((session: PreviewSession): void => {
  session.webRequest.onBeforeRequest(({ url, method, resourceType }, reply) => {
    reply({ cancel: !localRequest(url, method, resourceType) });
  });
  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((_source, _name, reply) => reply(false));
  session.on("will-download", (event) => event.preventDefault());
}) satisfies (session: Session) => void;
