// Where the unified window's views stand (round 6, the screens of docs/prototype/unified-window,
// v2#16): the top bar across the window, Chat below it, and the right panel beside Chat in a wide
// window or over Chat's right side in a narrow one, as the prototype's 780 px breakpoint does.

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

export const TOPBAR_HEIGHT = 46;
// The panel beside Chat in a wide window; at the breakpoint and below it lies over Chat's right
// side, NARROW_PANEL wide at most and never past NARROW_SHARE of the window.
export const PANEL_WIDTH = 470;
export const NARROW_BREAKPOINT = 780;
const NARROW_PANEL = 380;
const NARROW_SHARE = 0.88;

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
  const edge = Math.max(0, Math.round(inset));
  const inner = unifiedLayoutInside(
    {
      width: Math.max(0, Math.round(window.width) - 2 * edge),
      height: Math.max(0, Math.round(window.height) - 2 * edge),
    },
    panelOpen,
    bubble,
    chatShown,
  );
  const moved = (bounds: Bounds): Bounds => ({ ...bounds, x: bounds.x + edge, y: bounds.y + edge });
  return {
    topbar: moved(inner.topbar),
    chat: moved(inner.chat),
    panel: inner.panel === undefined ? undefined : moved(inner.panel),
  };
};

const unifiedLayoutInside = (
  window: { readonly width: number; readonly height: number },
  panelOpen: boolean,
  bubble: number,
  chatShown: boolean,
): UnifiedLayout => {
  const { width, height } = window;
  const top = Math.min(TOPBAR_HEIGHT, height);
  const below = height - top;
  const grown = Math.min(height, top + Math.max(0, Math.round(bubble)));
  const topbar = { x: 0, y: 0, width, height: grown };
  if (!chatShown) {
    return {
      topbar,
      chat: { x: 0, y: top, width: 0, height: 0 },
      panel: panelOpen ? { x: 0, y: top, width, height: below } : undefined,
    };
  }
  if (!panelOpen) return { topbar, chat: { x: 0, y: top, width, height: below }, panel: undefined };
  if (width <= NARROW_BREAKPOINT) {
    const panelWidth = Math.min(NARROW_PANEL, Math.floor(width * NARROW_SHARE));
    return {
      topbar,
      chat: { x: 0, y: top, width, height: below },
      panel: { x: width - panelWidth, y: top, width: panelWidth, height: below },
    };
  }
  const panelWidth = Math.min(PANEL_WIDTH, width);
  return {
    topbar,
    chat: { x: 0, y: top, width: width - panelWidth, height: below },
    panel: { x: width - panelWidth, y: top, width: panelWidth, height: below },
  };
};
