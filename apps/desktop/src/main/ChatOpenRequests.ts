// The switcher's choice of an Environment, opened in Chat (docs/architecture/v2-boundary.md §4):
// prepare, ready, commit, then opened or cancelled, numbered per request. Only the main process
// holds the deadline; Chat has no timer. The right panel follows a choice only after its opened.

export type OpenOrder =
  | { readonly kind: "prepare"; readonly requestId: number; readonly environmentId: string }
  | { readonly kind: "cancel"; readonly requestId: number }
  | { readonly kind: "commit"; readonly requestId: number };

export interface OpenAnswer {
  readonly kind: "ready" | "opened" | "cancelled" | "failed";
  readonly requestId: number;
}

// What the top bar says: "opening" until the commit, "finishing" until the result, "failed" for
// a while after a choice that did not open.
export interface ChatOpenState {
  readonly phase: "opening" | "finishing" | "failed";
  readonly environmentId: string;
}

export interface ChatOpenRequestsOptions {
  readonly now: () => number;
  readonly setTimer: (callback: () => void, ms: number) => unknown;
  readonly clearTimer: (timer: unknown) => void;
  // From the click: the queue's wait counts. Commit only until deadline - commitReserve.
  readonly deadlineMs: number;
  readonly commitReserveMs: number;
  readonly failedShownMs: number;
  readonly send: (viewId: number, order: OpenOrder) => void;
  readonly isListed: (environmentId: string) => boolean;
  // Chat opened the Environment of the latest choice: the right panel follows it.
  readonly opened: (environmentId: string) => void;
  readonly changed: () => void;
}

export interface ChatOpenRequests {
  readonly choose: (environmentId: string) => void;
  readonly viewReady: (viewId: number) => void;
  readonly viewGone: (viewId: number) => void;
  readonly answer: (viewId: number, answer: OpenAnswer) => void;
  readonly catalogChanged: () => void;
  readonly signedOut: () => void;
  readonly close: () => void;
  readonly state: () => ChatOpenState | null;
}

interface Pending {
  readonly requestId: number;
  readonly viewId: number;
  readonly environmentId: string;
  readonly deadline: number;
  committed: boolean;
  cancelSent: boolean;
  opened: boolean;
}

interface Queued {
  readonly environmentId: string;
  readonly deadline: number;
}

export const make = (options: ChatOpenRequestsOptions): ChatOpenRequests => {
  // Never reused, so an old document's or request's answer cannot match a new request.
  let lastRequestId = 0;
  const readyViews: Array<number> = [];
  let pending: Pending | null = null;
  let queued: Queued | null = null;
  let shown: ChatOpenState | null = null;
  let closed = false;
  let deadlineTimer: unknown = null;
  let shownTimer: unknown = null;

  const show = (next: ChatOpenState | null) => {
    if (shownTimer !== null) {
      options.clearTimer(shownTimer);
      shownTimer = null;
    }
    const same = next?.phase === shown?.phase && next?.environmentId === shown?.environmentId;
    shown = next;
    if (next?.phase === "failed" && !closed) {
      const timer = options.setTimer(() => {
        if (shownTimer !== timer) return;
        shownTimer = null;
        show(null);
      }, options.failedShownMs);
      shownTimer = timer;
    }
    if (!same) options.changed();
  };

  const cancel = (request: Pending) => {
    request.cancelSent = true;
    options.send(request.viewId, { kind: "cancel", requestId: request.requestId });
  };

  // A request ends for the main process once Chat can do nothing more for it: before a commit at
  // once, after a commit only with Chat's cancelled (or failed, or its view gone).
  const ended = (request: Pending) => {
    if (pending === request) pending = null;
    dispatch();
  };

  const armDeadline = () => {
    if (deadlineTimer !== null) {
      options.clearTimer(deadlineTimer);
      deadlineTimer = null;
    }
    const due =
      queued?.deadline ?? (pending !== null && !pending.cancelSent ? pending.deadline : null);
    if (due === null || closed) return;
    const timer = options.setTimer(
      () => {
        if (deadlineTimer !== timer) return;
        deadlineTimer = null;
        expire();
      },
      Math.max(0, due - options.now()),
    );
    deadlineTimer = timer;
  };

  // The real clock decides, not only the timer's callback.
  const expire = () => {
    const now = options.now();
    if (queued !== null && now >= queued.deadline) {
      const late = queued;
      queued = null;
      show({ phase: "failed", environmentId: late.environmentId });
    }
    if (pending !== null && !pending.cancelSent && now >= pending.deadline) {
      const late = pending;
      cancel(late);
      show({ phase: "failed", environmentId: late.environmentId });
      if (!late.committed) ended(late);
    }
    armDeadline();
  };

  const dispatch = () => {
    if (closed || pending !== null || queued === null) {
      armDeadline();
      return;
    }
    const viewId = readyViews.at(-1);
    if (viewId === undefined) {
      armDeadline();
      return;
    }
    const choice = queued;
    queued = null;
    if (options.now() >= choice.deadline) {
      show({ phase: "failed", environmentId: choice.environmentId });
      armDeadline();
      return;
    }
    lastRequestId += 1;
    pending = {
      requestId: lastRequestId,
      viewId,
      environmentId: choice.environmentId,
      deadline: choice.deadline,
      committed: false,
      cancelSent: false,
      opened: false,
    };
    options.send(viewId, {
      kind: "prepare",
      requestId: lastRequestId,
      environmentId: choice.environmentId,
    });
    armDeadline();
  };

  return {
    choose: (environmentId) => {
      if (closed || !options.isListed(environmentId)) return;
      queued = { environmentId, deadline: options.now() + options.deadlineMs };
      // The newer choice ends the earlier one. Cancel is idempotent, so a request still waiting
      // for Chat's cancelled gets it again: Chat may have answered nothing yet.
      if (pending !== null) {
        const earlier = pending;
        cancel(earlier);
        if (!earlier.committed) pending = null;
      }
      show({ phase: "opening", environmentId });
      dispatch();
    },
    viewReady: (viewId) => {
      if (closed || readyViews.includes(viewId)) return;
      readyViews.push(viewId);
      dispatch();
    },
    viewGone: (viewId) => {
      const at = readyViews.indexOf(viewId);
      if (at >= 0) readyViews.splice(at, 1);
      if (pending?.viewId !== viewId) return;
      const gone = pending;
      pending = null;
      // Its document took the request with it: nothing to report, the panel stays.
      if (
        queued === null &&
        shown?.environmentId === gone.environmentId &&
        shown.phase !== "failed"
      ) {
        show(null);
      }
      dispatch();
    },
    answer: (viewId, answer) => {
      const request = pending;
      // An old document's or request's answer neither revives a request nor takes a new one.
      if (closed || request === null || request.viewId !== viewId) return;
      if (answer.requestId !== request.requestId) return;
      switch (answer.kind) {
        case "ready": {
          if (request.committed || request.cancelSent) return;
          if (options.now() > request.deadline - options.commitReserveMs) {
            cancel(request);
            show({ phase: "failed", environmentId: request.environmentId });
            ended(request);
            return;
          }
          request.committed = true;
          options.send(viewId, { kind: "commit", requestId: request.requestId });
          show({ phase: "finishing", environmentId: request.environmentId });
          armDeadline();
          return;
        }
        case "opened": {
          if (!request.committed || request.opened) return;
          request.opened = true;
          // In time, or late while no newer choice waits: Chat is there now, the panel follows.
          if (queued === null && options.isListed(request.environmentId)) {
            options.opened(request.environmentId);
            show(null);
          }
          if (!request.cancelSent) ended(request);
          else armDeadline();
          return;
        }
        case "cancelled": {
          // Only "Chat handled the cancel, or ended the request itself": never takes back opened.
          if (!request.cancelSent && queued === null && !request.opened) {
            if (shown?.environmentId === request.environmentId && shown.phase !== "failed") {
              show(null);
            }
          }
          ended(request);
          return;
        }
        case "failed": {
          if (request.opened) return;
          if (!request.cancelSent && queued === null) {
            show({ phase: "failed", environmentId: request.environmentId });
          }
          ended(request);
          return;
        }
      }
    },
    catalogChanged: () => {
      if (closed) return;
      if (queued !== null && !options.isListed(queued.environmentId)) {
        queued = null;
        show(null);
      }
      // Before a commit Chat stops; after it, Chat ends its one write and its opened does not move
      // the panel to an Environment no longer listed.
      if (pending !== null && !pending.cancelSent && !options.isListed(pending.environmentId)) {
        const removed = pending;
        cancel(removed);
        if (shown?.environmentId === removed.environmentId) show(null);
        if (!removed.committed) ended(removed);
      }
      armDeadline();
    },
    signedOut: () => {
      pending = null;
      queued = null;
      readyViews.length = 0;
      show(null);
      armDeadline();
    },
    close: () => {
      closed = true;
      pending = null;
      queued = null;
      readyViews.length = 0;
      if (deadlineTimer !== null) options.clearTimer(deadlineTimer);
      if (shownTimer !== null) options.clearTimer(shownTimer);
      deadlineTimer = null;
      shownTimer = null;
      shown = null;
    },
    state: () => shown,
  };
};
