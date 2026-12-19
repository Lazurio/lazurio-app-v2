import * as Option from "effect/Option";

import { stripLabelOf } from "../../shared/agentBar.ts";
import type { UnifiedWindowOptions } from "../UnifiedWindow.ts";
import { LOCAL_ORIGIN } from "../Navigation.ts";

// No agent, sign-in or pending update. Do not invent a status to make the bar appear.
export const previewOptions: Pick<
  UnifiedWindowOptions,
  "remoteUrl" | "nativeChat" | "statusShown" | "labelShown"
> = {
  remoteUrl: Option.none(),
  statusShown: () => false,
  labelShown: () => stripLabelOf(null, undefined) !== "none",
};

export const previewLayout = () => ({
  chatShown: previewOptions.nativeChat?.startInChat === true,
  panelOpen: Option.isSome(previewOptions.remoteUrl),
  statusShown: previewOptions.statusShown(),
  labelShown: previewOptions.labelShown(),
});

// Exact, canonical local URLs only. This narrows the local scheme for the preview;
// a renderer request filter cannot attest to isolation of the whole process.
export const localRequest = (url: string, method: string, kind: string): boolean => {
  if (method !== "GET") return false;
  const entry = LOCAL_ORIGIN + "/index.html";
  if (kind === "mainFrame") return url === entry || url === entry + "?view=unified-topbar";
  const prefix = LOCAL_ORIGIN + "/assets/";
  if (!url.startsWith(prefix)) return false;
  const asset = url.slice(prefix.length);
  if (kind === "script") return /^[a-zA-Z0-9_-]+[.]js$/.test(asset);
  return kind === "stylesheet" && /^[a-zA-Z0-9_-]+[.]css$/.test(asset);
};

// Keep the development build's graph small enough to review, including the actual top bar.
const sources = new Set([
  "ui/preview/index.html",
  "ui/preview/main.tsx",
  "ui/preview/Overview.tsx",
  "ui/preview/overview.css",
  "ui/styles.css",
  "ui/Bubble.tsx",
  "ui/UnifiedTopBar.tsx",
  "ui/StripLabel.tsx",
  "ui/EnvironmentSwitch.tsx",
  "ui/messages.ts",
  "ui/downloadSentence.ts",
  "ui/followState.ts",
  "ui/networkSentences.ts",
  "ui/networkSignIn.ts",
  "ui/switcherRows.ts",
  "ui/updateNote.ts",
  "shared/agentBar.ts",
  "shared/appName.ts",
  "shared/networkBar.ts",
]);
export const localModule = (id: string): boolean => {
  const path = id.replaceAll("\\", "/");
  const marker = "/apps/desktop/src/";
  const at = path.lastIndexOf(marker);
  if (at >= 0) return sources.has(path.slice(at + marker.length));
  return (
    /\/node_modules\/(react|react-dom|scheduler)\/[^?]+[.]js$/.test(path) ||
    path === "\0vite/modulepreload-polyfill.js" ||
    path === "\0rolldown/runtime.js"
  );
};
