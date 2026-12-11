// Which local page a view shows, by its address: the column, the Agent Desktop window
// (?view=agent-desktop), the unified window's top bar (?view=unified-topbar), or the waiting page
// (#waiting). One bundle serves them all. Fixture pages are served only to end-to-end tests.
export type LocalView =
  | "column"
  | "agent-desktop"
  | "agent-desktop-fixtures"
  | "unified-topbar"
  | "waiting";

export const viewOf = (search: string, hash: string): LocalView => {
  if (hash === "#waiting") return "waiting";
  const view = new URLSearchParams(search).get("view");
  return view === "agent-desktop" || view === "agent-desktop-fixtures" || view === "unified-topbar"
    ? view
    : "column";
};
