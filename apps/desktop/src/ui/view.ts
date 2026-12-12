// Which local page a view shows, by its address: the column, the Agent Desktop window
// (?view=agent-desktop), the strip of tabs (?view=tabs), the unified window's top bar
// (?view=unified-topbar, with Native Chat's flag) or the waiting page (#waiting). One bundle serves
// them all. Fixture pages are served only to end-to-end tests by LocalScheme.
export type LocalView =
  | "column"
  | "agent-desktop"
  | "agent-desktop-fixtures"
  | "tabs"
  | "unified-topbar"
  | "waiting";

export const viewOf = (search: string, hash: string): LocalView => {
  if (hash === "#waiting") return "waiting";
  const view = new URLSearchParams(search).get("view");
  return view === "agent-desktop" ||
    view === "agent-desktop-fixtures" ||
    view === "tabs" ||
    view === "unified-topbar"
    ? view
    : "column";
};
