import { useEffect, useState } from "react";

import type { ShellView, TabsView } from "../shared/bridge.ts";

import { followState } from "./followState.ts";
import { localeOf, messages } from "./messages.ts";
import { StripLabel } from "./StripLabel.tsx";

// The unified window's top bar (round 6, docs/prototype/unified-window): Lazurio's name, the 0248
// frame's label over its middle (screens 07 and 08; NativeChatPanel draws the frame), and today's
// strip label with the agent's Stop (StripLabel.tsx), its bubble within the room below the bar.
export function UnifiedTopBar() {
  const words = messages[localeOf(navigator.language)];
  const [view, setView] = useState<ShellView | null>(null);
  const [tabs, setTabs] = useState<TabsView | null>(null);
  useEffect(
    () => followState(window.lazurio.shell.subscribe, window.lazurio.shell.getState, setView),
    [],
  );
  useEffect(
    () => followState(window.lazurio.tabs.subscribe, window.lazurio.tabs.getState, setTabs),
    [],
  );
  const frame = view?.frame ?? null;
  return (
    <div className="tabs unified-topbar" data-page="none" data-frame={frame?.tone ?? "none"}>
      <div className="unified-topbar__brand">Lazurio</div>
      {frame === null ? null : (
        <div className="unified-frame" role="note" data-tone={frame.tone}>
          <span className="unified-frame__tag">
            {frame.tone === "red" ? words.frame.serviced : words.frame.shared}
          </span>
          <span className="unified-frame__sep" aria-hidden="true">
            ·
          </span>
          <span className="unified-frame__name">{frame.environment}</span>
        </div>
      )}
      <StripLabel text={words} room={tabs?.bubbleRoom} />
    </div>
  );
}
