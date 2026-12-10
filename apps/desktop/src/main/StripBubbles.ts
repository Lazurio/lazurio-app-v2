import type { TabsView } from "../shared/bridge.ts";

// The strip label's bubble (Bubble.tsx) in a strip other than the main window's: the unified
// window's top bar (NativeChatPanel.ts) grows its own view for it. Its page asks with the tab
// command "Bubble" and reads the room below its bar from the tabs' state, as the main window's strip
// does; MainWindow, which serves those channels, answers for the strip the page belongs to.

interface Strip {
  readonly resize: (height: number) => void;
  // The height below the strip's bar, where its bubble may lie.
  readonly room: () => number;
}

const strips = new Map<number, Strip>();

// The page's own strip takes its bubble's height, and says its room, until the page ends.
export const takeBubble = (
  contents: Pick<Electron.WebContents, "id" | "once">,
  strip: Strip,
): void => {
  const id = contents.id;
  strips.set(id, strip);
  contents.once("destroyed", () => strips.delete(id));
};

// The strip a page's bubble belongs to, none for the main window's own.
export const bubbleOf = (senderId: number): Strip | undefined => strips.get(senderId);

// The strip state of a strip without a remote page: only the room its bubble has.
export const roomView = (room: number): TabsView => ({
  hasPage: false,
  loading: false,
  microphone: false,
  canGoBack: false,
  canGoForward: false,
  bubbleRoom: Math.max(0, Math.round(room)),
});
