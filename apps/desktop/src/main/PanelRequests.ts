// The right panel's openings in the unified window (NativeChatPanel.ts): each is a request, its page
// had asynchronously. Only the latest request still waiting may show its page or end in a failure;
// a toggle while it waits calls it off, and a window that closes calls off whatever waits, so an
// earlier request's late answer opens nothing and cancels nothing.

export interface PanelRequests {
  // A toggle while the panel is closed: a new request's id, or none when it called one off.
  readonly toggle: () => number | undefined;
  // Request `id` has its page: whether it may show it now. Settles it either way.
  readonly settle: (id: number) => boolean;
  // Request `id` failed: it no longer waits; a later request still does.
  readonly fail: (id: number) => void;
  // The window closed: nothing waits any more.
  readonly reset: () => void;
  // Whether a request waits for its page.
  readonly waiting: () => boolean;
}

export const makePanelRequests = (): PanelRequests => {
  let latest = 0;
  let waiting: number | undefined;
  return {
    toggle: () => {
      if (waiting !== undefined) {
        waiting = undefined;
        return undefined;
      }
      latest += 1;
      waiting = latest;
      return latest;
    },
    settle: (id) => {
      if (waiting !== id) return false;
      waiting = undefined;
      return true;
    },
    fail: (id) => {
      if (waiting === id) waiting = undefined;
    },
    reset: () => {
      waiting = undefined;
    },
    waiting: () => waiting !== undefined,
  };
};
