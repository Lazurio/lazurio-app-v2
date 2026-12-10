import { useEffect, useState } from "react";

import type { TabsView } from "../shared/bridge.ts";

import { followState } from "./followState.ts";
import { localeOf, messages } from "./messages.ts";
import { StripLabel } from "./StripLabel.tsx";

// The unified window's top bar (round 6, the screens of docs/prototype/unified-window): Lazurio's
// name and, as today's strip of tabs has it, what the person needs to know with the agent's Stop
// (StripLabel.tsx). Its bubble opens below the bar within the room the window says it has there.
export function UnifiedTopBar() {
  const words = messages[localeOf(navigator.language)];
  const [tabs, setTabs] = useState<TabsView | null>(null);
  useEffect(
    () => followState(window.lazurio.tabs.subscribe, window.lazurio.tabs.getState, setTabs),
    [],
  );
  return (
    <div className="tabs unified-topbar" data-page="none">
      <div className="unified-topbar__brand">Lazurio</div>
      <StripLabel text={words} room={tabs?.bubbleRoom} />
    </div>
  );
}
