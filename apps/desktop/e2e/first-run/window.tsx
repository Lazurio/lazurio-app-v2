// Built by the Electron suite alone. A first run is explicit in this window only.
// Leave the real local view in place for an existing account or a network problem.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { AgentDesktopWindow } from "../../src/ui/AgentDesktopWindow.tsx";
import { FirstRunSignIn } from "../../src/ui/FirstRunSignIn.tsx";
import { localeOf } from "../../src/ui/messages.ts";
import "../../src/ui/styles.css";

const bridge = window.lazurio;
const locale = localeOf(new URLSearchParams(location.search).get("lang") ?? navigator.language);
document.documentElement.lang = locale;

// Count at the renderer boundary, before AuthClient could mask a double start.
let attempts = 0;
const counted = (start: () => Promise<void>) => () => {
  document.body.dataset["attempts"] = String(++attempts);
  return start();
};
const actions = {
  onStatus: bridge.onStatus,
  status: bridge.status,
  signIn: counted(bridge.signIn),
  signInElsewhere: counted(bridge.signInElsewhere),
  copySignIn: bridge.copySignIn,
  finishSignInElsewhere: bridge.finishSignInElsewhere,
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
