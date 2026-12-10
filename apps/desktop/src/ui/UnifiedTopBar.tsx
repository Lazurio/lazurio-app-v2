import { localeOf, messages } from "./messages.ts";
import { StripLabel } from "./StripLabel.tsx";

// The unified window's top bar (round 6, the screens of docs/prototype/unified-window): Lazurio's
// name and, as today's strip of tabs has it, what the person needs to know with the agent's Stop
// (StripLabel.tsx). Its bubble opens below the bar: the window grows this view over Chat for it.
export function UnifiedTopBar() {
  const words = messages[localeOf(navigator.language)];
  return (
    <div className="tabs unified-topbar" data-page="none">
      <div className="unified-topbar__brand">Lazurio</div>
      <StripLabel text={words} />
    </div>
  );
}
