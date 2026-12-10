import { useEffect, useState } from "react";

import type { ShellView } from "../shared/bridge.ts";

import { followState } from "./followState.ts";
import { localeOf, messages } from "./messages.ts";

// The unified window's top bar (round 6, the screens of docs/prototype/unified-window): Lazurio's
// name, and over its middle the 0248 frame's label while the Environment shown is shared or someone
// else's (screens 07 and 08); the window draws the frame itself (NativeChatPanel.ts).
export function UnifiedTopBar() {
  const words = messages[localeOf(navigator.language)].frame;
  const [view, setView] = useState<ShellView | null>(null);
  useEffect(
    () => followState(window.lazurio.shell.subscribe, window.lazurio.shell.getState, setView),
    [],
  );
  const frame = view?.frame ?? null;
  return (
    <div className="tabs unified-topbar" data-page="none" data-frame={frame?.tone ?? "none"}>
      <div className="unified-topbar__brand">Lazurio</div>
      {frame === null ? null : (
        <div className="unified-frame" role="note" data-tone={frame.tone}>
          <span className="unified-frame__tag">
            {frame.tone === "red" ? words.serviced : words.shared}
          </span>
          <span className="unified-frame__sep" aria-hidden="true">
            ·
          </span>
          <span className="unified-frame__name">{frame.environment}</span>
        </div>
      )}
    </div>
  );
}
