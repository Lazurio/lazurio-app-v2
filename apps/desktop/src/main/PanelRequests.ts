// The right panel's openings in the unified window (NativeChatPanel.ts): each is a request, its page
// had asynchronously. Only the latest request still waiting may show its page or end in a failure;
// a toggle while it waits calls it off, and a window that closes calls off whatever waits, so an
// earlier request's late answer opens nothing and cancels nothing.

import * as Option from "effect/Option";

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

export interface PanelOpeningsOptions<Page> {
  // Whether the panel shows a page now.
  readonly shown: () => boolean;
  // The page of the Environment chosen at the time of asking; none when there is none to open.
  readonly page: () => Promise<Option.Option<Page>>;
  // An opening began: the window opens first.
  readonly starting: () => void;
  readonly show: (page: Page) => void;
  readonly close: () => void;
  readonly failed: (cause: unknown) => void;
}

export interface PanelOpenings {
  // Opens the panel, or closes it, or calls off its opening.
  readonly toggle: () => void;
  // Another Environment was chosen: the panel shown or opening closes and opens again on it; the
  // earlier Environment's page, whenever it answers, shows nothing.
  readonly environmentChanged: () => void;
  // The window closed.
  readonly reset: () => void;
}

// The right panel's openings apart from Electron's views (NativeChatPanel.ts), so that their order
// can be tested with pages that answer when a test says.
export const makePanelOpenings = <Page>(options: PanelOpeningsOptions<Page>): PanelOpenings => {
  const requests = makePanelRequests();
  const toggle = () => {
    if (options.shown()) return options.close();
    const id = requests.toggle();
    if (id === undefined) return;
    options.starting();
    void options.page().then(
      (page) => {
        if (!requests.settle(id) || Option.isNone(page) || options.shown()) return;
        options.show(page.value);
      },
      (cause: unknown) => {
        requests.fail(id);
        options.failed(cause);
      },
    );
  };
  return {
    toggle,
    environmentChanged: () => {
      const shown = options.shown() || requests.waiting();
      requests.reset();
      options.close();
      if (shown) toggle();
    },
    reset: requests.reset,
  };
};
