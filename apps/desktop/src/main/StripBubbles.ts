// The strip label's bubble (Bubble.tsx) in a strip other than the main window's: the unified
// window's top bar (NativeChatPanel.ts) grows its own view for it. Its page asks with the tab
// command "Bubble", as the main window's strip does, and MainWindow, which serves that channel,
// hands the height to the strip the page belongs to.

const strips = new Map<number, (height: number) => void>();

// The page's own strip takes its bubble's height until the page ends.
export const takeBubble = (
  contents: Pick<Electron.WebContents, "id" | "once">,
  resize: (height: number) => void,
): void => {
  const id = contents.id;
  strips.set(id, resize);
  contents.once("destroyed", () => strips.delete(id));
};

// The strip a page's bubble belongs to, none for the main window's own.
export const bubbleOf = (senderId: number): ((height: number) => void) | undefined =>
  strips.get(senderId);
