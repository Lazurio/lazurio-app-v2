// Which local page a view shows, by its address: the column, the Agent Desktop window
// (?view=agent-desktop), the isolated Native Chat window (?view=native-chat), the strip of tabs
// (?view=tabs) or the waiting page (#waiting). One bundle serves them all. Fixture pages are
// served only to end-to-end tests by LocalScheme.
export type LocalView =
  | "column"
  | "agent-desktop"
  | "agent-desktop-fixtures"
  | "native-chat"
  | "native-chat-fixtures"
  | "tabs"
  // The unified window's top bar (UnifiedTopBar.tsx), with Native Chat's flag.
  | "unified-topbar"
  | "waiting";

export const viewOf = (search: string, hash: string): LocalView => {
  if (hash === "#waiting") return "waiting";
  const view = new URLSearchParams(search).get("view");
  return view === "agent-desktop" ||
    view === "agent-desktop-fixtures" ||
    view === "native-chat" ||
    view === "native-chat-fixtures" ||
    view === "tabs" ||
    view === "unified-topbar"
    ? view
    : "column";
};
