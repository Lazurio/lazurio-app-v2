import type { ShellView } from "../shared/bridge.ts";

import type { Text } from "./messages.ts";

// What the top bar's Environment switcher (EnvironmentSwitch.tsx) says of its rows, apart from
// drawing them: the main process holds the dialog's state and chooses by its cursor (ShellBridge.ts).

type Switcher = NonNullable<ShellView["switcher"]>;
type Row = Switcher["sections"][number]["rows"][number];
type Title = Switcher["sections"][number]["title"];

export const sectionTitle = (title: Title, words: Text["switcher"]): string => {
  switch (title._tag) {
    case "Recent":
      return words.recent;
    case "Home":
      return words.home;
    case "Organization":
      return title.name ?? words.withoutOrganization;
  }
};

// The kind as people name it (decision 0207), none for the catalog's "services". An Environment the
// person services is someone else's, whatever its kind, as the red 0248 frame around it says.
const kindOf = (row: Row, words: Text["switcher"]): string | undefined => {
  if (row.access === "service") return words.kinds.serviced;
  switch (row.kind) {
    case "personal":
      return words.kinds.personal;
    case "work":
    case "automated":
      return words.kinds.work;
    case "team":
      return words.kinds.team;
    case "services":
      return undefined;
  }
};

// The line under a row's name: its Organization and its kind, as far as they are known.
export const rowDetail = (row: Row, words: Text["switcher"]): string =>
  [row.organization, kindOf(row, words)].filter((part) => part !== undefined).join(" · ");

// The cursor's index of each row: the rows in the sections' order, as the main process counts them.
export const indexed = (
  sections: Switcher["sections"],
): ReadonlyArray<{
  readonly title: Title;
  readonly rows: ReadonlyArray<{ readonly row: Row; readonly index: number }>;
}> => {
  let index = 0;
  return sections.map((section) => ({
    title: section.title,
    rows: section.rows.map((row) => ({ row, index: index++ })),
  }));
};

// The moves that bring the cursor from `cursor` to `index`: the bridge moves it by one at a time.
export const movesTo = (cursor: number, index: number): ReadonlyArray<1 | -1> =>
  Array.from({ length: Math.abs(index - cursor) }, () => (index > cursor ? 1 : -1));

// The system's way of writing the shortcut (EnvironmentShortcut.ts): Cmd+Shift+E on a Mac.
export const shortcutKeys = (mac: boolean): string => (mac ? "⌘⇧E" : "Ctrl+Shift+E");
