import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { localeOf } from "../messages.ts";
import { UnifiedTopBar } from "../UnifiedTopBar.tsx";
import { Overview } from "./Overview.tsx";
import "../styles.css";
import "./overview.css";

// The host's own top-bar view alone uses the existing local preload. Never emulate its bridge.
const root = document.getElementById("root");
if (root !== null && location.hash === "") {
  const locale = localeOf(navigator.language);
  document.documentElement.lang = locale;
  if (location.search === "") {
    createRoot(root).render(
      <StrictMode>
        <Overview locale={locale} />
      </StrictMode>,
    );
  } else if (
    location.href === "lazurio-app://shell/index.html?view=unified-topbar" &&
    window.lazurio !== undefined
  ) {
    createRoot(root).render(
      <StrictMode>
        <UnifiedTopBar />
      </StrictMode>,
    );
  }
}
