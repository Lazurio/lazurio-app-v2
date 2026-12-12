import { useCallback, useEffect, useState } from "react";

import type { ShellView } from "../shared/bridge.ts";

import { followState } from "./followState.ts";
import { localeOf, messages } from "./messages.ts";
import { StripLabel } from "./StripLabel.tsx";

// The unified window's top bar (round 6 + 7.2): Lazurio's name, the 0248 frame's label over its
// middle (screens 07 and 08; NativeChatPanel draws the frame), and the strip label with the agent's
// Stop (StripLabel.tsx). Its bubble room and height go through ShellBridge (lazurio:shell-*).
export function UnifiedTopBar() {
  const words = messages[localeOf(navigator.language)];
  const [shell, setShell] = useState<ShellView | null>(null);
  useEffect(
    () => followState(window.lazurio.shell.subscribe, window.lazurio.shell.getState, setShell),
    [],
  );
  const reportBubble = useCallback((height: number) => {
    void window.lazurio.shell.command({ _tag: "Bubble", height });
  }, []);
  const frame = shell?.frame ?? null;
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
      <StripLabel text={words} room={shell?.bubbleRoom} onBubble={reportBubble} />
    </div>
  );
}
