// Built by the Electron suite alone. A first run is explicit in this window only.
// Leave the real local view in place for an existing account or a network problem.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import type { AppStatus } from "../../src/shared/bridge.ts";
import { AgentDesktopWindow } from "../../src/ui/AgentDesktopWindow.tsx";
import { FirstRunSignIn } from "../../src/ui/FirstRunSignIn.tsx";
import { localeOf } from "../../src/ui/messages.ts";
import "../../src/ui/styles.css";

const bridge = window.lazurio;
const params = new URLSearchParams(location.search);
const locale = localeOf(params.get("lang") ?? navigator.language);
const scenario = params.get("scenario");
document.documentElement.lang = locale;

// Count at the renderer boundary, before AuthClient could mask a double start.
let attempts = 0;
let finishes = 0;
const counted = (start: () => Promise<void>) => async () => {
  document.body.dataset["attempts"] = String(++attempts);
  // In the paired-click test only, isolate the card's guard from IPC timing.
  // Once released, the same real action runs through the normal preload.
  if (scenario === "paired") {
    document.body.dataset["held"] = "true";
    await new Promise<void>((resolve) => {
      document.addEventListener("continue-sign-in", () => resolve(), { once: true });
    });
    delete document.body.dataset["held"];
  }
  return start();
};
// Only this test entry can substitute a status or simulate a clipboard failure.
const forScenario = (status: AppStatus): AppStatus => {
  switch (scenario) {
    case "needs-sign-in":
      return { ...status, account: scenario };
    case "policy":
    case "user-setting":
      return { ...status, tailnetSource: scenario };
    default:
      return status;
  }
};
let failCopy = scenario === "copy-error";
const actions = {
  onStatus: (listener: (status: AppStatus) => void) =>
    bridge.onStatus((status) => listener(forScenario(status))),
  status: async () => forScenario(await bridge.status()),
  signIn: counted(bridge.signIn),
  signInElsewhere: counted(bridge.signInElsewhere),
  copySignIn: async () => {
    if (failCopy) {
      failCopy = false;
      throw new Error("Clipboard unavailable");
    }
    await bridge.copySignIn();
  },
  finishSignInElsewhere: (address: string) => {
    document.body.dataset["finishes"] = String(++finishes);
    return bridge.finishSignInElsewhere(address);
  },
};

const root = document.getElementById("root");
if (root !== null)
  createRoot(root).render(
    <StrictMode>
      <FirstRunSignIn locale={locale} actions={actions}>
        <AgentDesktopWindow />
      </FirstRunSignIn>
    </StrictMode>,
  );
