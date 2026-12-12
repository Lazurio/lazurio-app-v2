// Where the unified main window's views stand (round 6 + round 7.3): optional left Status column
// (360 px wide, or full width below 640 px), the 46 px top bar, optional Chat, and the right panel
// (beside Chat in a wide window, over Chat's right side at <= 780 px, or full width without Chat).

interface Bounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface UnifiedLayout {
  readonly topbar: Bounds;
  readonly chat: Bounds;
  // Absent while the panel is closed.
  readonly panel: Bounds | undefined;
}

export interface UnifiedWindowLayout {
  readonly localVisible: boolean;
  readonly local: Bounds;
  readonly statusFullWidth: boolean;
  readonly topbarVisible: boolean;
  readonly topbar: Bounds;
  readonly chatVisible: boolean;
  readonly chat: Bounds;
  readonly panelVisible: boolean;
  readonly panel: Bounds | undefined;
  readonly bubbleRoom: number;
}

export const TOPBAR_HEIGHT = 46;
// The panel beside Chat in a wide window; at the breakpoint and below it lies over Chat's right
// side, NARROW_PANEL wide at most and never past NARROW_SHARE of the window.
export const PANEL_WIDTH = 470;
export const NARROW_BREAKPOINT = 780;
const NARROW_PANEL = 380;
const NARROW_SHARE = 0.88;
// The app's status column beside the workspace; below NARROW_STATUS_WIDTH it takes the full window.
export const STATUS_COLUMN_WIDTH = 360;
export const NARROW_STATUS_WIDTH = 640;

const ZERO: Bounds = { x: 0, y: 0, width: 0, height: 0 };

// `inset` leaves room around the views for the 0248 frame (EnvironmentFrame.ts), which the window's
// own background draws. `bubble` is the height the top bar's status bubble takes over Chat/panel
// while it is open. When `chatShown` is false, the open panel takes the full width below the bar.
export const unifiedLayout = (
  window: { readonly width: number; readonly height: number },
  panelOpen: boolean,
  inset = 0,
  bubble = 0,
  chatShown = true,
): UnifiedLayout => {
  const full = unifiedWindowLayout({
    width: window.width,
    height: window.height,
    chatShown,
    panelOpen,
    statusShown: false,
    labelShown: true,
    inset,
    bubble,
  });
  return { topbar: full.topbar, chat: full.chat, panel: full.panel };
};

export const unifiedWindowLayout = (options: {
  readonly width: number;
  readonly height: number;
  readonly chatShown: boolean;
  readonly panelOpen: boolean;
  readonly statusShown: boolean;
  readonly labelShown: boolean;
  readonly inset?: number;
  readonly bubble?: number;
}): UnifiedWindowLayout => {
  const edge = Math.max(0, Math.round(options.inset ?? 0));
  const width = Math.max(0, Math.round(options.width) - 2 * edge);
  const height = Math.max(0, Math.round(options.height) - 2 * edge);
  const bubble = Math.max(0, Math.round(options.bubble ?? 0));
  const top = Math.min(TOPBAR_HEIGHT, height);
  const below = height - top;
  const grown = Math.min(height, top + bubble);
  const move = (bounds: Bounds): Bounds => ({
    ...bounds,
    x: bounds.x + edge,
    y: bounds.y + edge,
  });

  // Dev launch without Chat and without a remote page: Status column fills the window, with the
  // top bar visible only while its strip label has something to say (agent, update, sign-in).
  if (!options.chatShown && !options.panelOpen) {
    const barH = options.labelShown ? top : 0;
    const barGrown = options.labelShown ? grown : 0;
    return {
      localVisible: true,
      local: move({ x: 0, y: barH, width, height: height - barH }),
      statusFullWidth: false,
      topbarVisible: options.labelShown,
      topbar: move({ x: 0, y: 0, width, height: barGrown }),
      chatVisible: false,
      chat: move({ x: 0, y: top, width: 0, height: 0 }),
      panelVisible: false,
      panel: undefined,
      bubbleRoom: Math.max(0, height - barH),
    };
  }

  // Narrow window with App status open: Status takes full width and hides the squeezed page/bar.
  if (options.statusShown && width < NARROW_STATUS_WIDTH) {
    return {
      localVisible: true,
      local: move({ x: 0, y: 0, width, height }),
      statusFullWidth: true,
      topbarVisible: false,
      topbar: move(ZERO),
      chatVisible: false,
      chat: move(ZERO),
      panelVisible: false,
      panel: options.panelOpen ? move(ZERO) : undefined,
      bubbleRoom: 0,
    };
  }

  const columnWidth = options.statusShown ? Math.min(STATUS_COLUMN_WIDTH, width) : 0;
  const workX = columnWidth;
  const workW = width - columnWidth;
  const topbar = move({ x: workX, y: 0, width: workW, height: grown });
  const local = move({ x: 0, y: 0, width: columnWidth, height });
  const localVisible = options.statusShown && columnWidth > 0;

  if (!options.chatShown) {
    return {
      localVisible,
      local,
      statusFullWidth: false,
      topbarVisible: workW > 0,
      topbar,
      chatVisible: false,
      chat: move({ x: workX, y: top, width: 0, height: 0 }),
      panelVisible: options.panelOpen && workW > 0,
      panel: options.panelOpen
        ? move({ x: workX, y: top, width: workW, height: below })
        : undefined,
      bubbleRoom: below,
    };
  }

  if (!options.panelOpen) {
    return {
      localVisible,
      local,
      statusFullWidth: false,
      topbarVisible: workW > 0,
      topbar,
      chatVisible: workW > 0,
      chat: move({ x: workX, y: top, width: workW, height: below }),
      panelVisible: false,
      panel: undefined,
      bubbleRoom: below,
    };
  }

  if (workW <= NARROW_BREAKPOINT) {
    const panelWidth = Math.min(NARROW_PANEL, Math.floor(workW * NARROW_SHARE));
    return {
      localVisible,
      local,
      statusFullWidth: false,
      topbarVisible: workW > 0,
      topbar,
      chatVisible: workW > 0,
      chat: move({ x: workX, y: top, width: workW, height: below }),
      panelVisible: panelWidth > 0,
      panel: move({ x: workX + workW - panelWidth, y: top, width: panelWidth, height: below }),
      bubbleRoom: below,
    };
  }

  const panelWidth = Math.min(PANEL_WIDTH, workW);
  return {
    localVisible,
    local,
    statusFullWidth: false,
    topbarVisible: workW > 0,
    topbar,
    chatVisible: workW - panelWidth > 0,
    chat: move({ x: workX, y: top, width: workW - panelWidth, height: below }),
    panelVisible: panelWidth > 0,
    panel: move({ x: workX + workW - panelWidth, y: top, width: panelWidth, height: below }),
    bubbleRoom: below,
  };
};
