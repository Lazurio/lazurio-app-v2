import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

// A bubble under the tab strip, over the page (prototypes-lazurio#179, B): the label's "Status" at
// the strip's end, or a tab's microphone under its tab. The strip's view grows by its height while
// it is open (TabCommand "Bubble"); a press elsewhere, Escape or leaving the strip closes it.

// The top bar's own height (UnifiedLayout.TOPBAR_HEIGHT); the bubble lies under it, over the page.
const STRIP_HEIGHT = 46;
// Room for the bubble's shadow below it, and its gap under the strip (styles.css, top: 46px).
const SHADOW = 24;
const GAP = 6;
// The bubble's height at most, however tall the window.
const BUBBLE_MAX = 480;

export function Bubble({
  title,
  closeLabel,
  room,
  place,
  toggle,
  name,
  width = 320,
  onBubble,
  onClose,
  children,
}: {
  readonly title: string;
  readonly closeLabel: string;
  // The height under the strip (TabsView.bubbleRoom or ShellView.bubbleRoom).
  readonly room: number | undefined;
  // At the strip's end, or from a point at the left (a tab's left edge).
  readonly place: { readonly end: true } | { readonly left: number };
  // The data-action of the button that opens and closes it: a press there is no press elsewhere.
  // Another button that toggles it too names it in data-bubble-toggle.
  readonly toggle: string;
  readonly name: string;
  // Its width at most, in px: a narrower window takes it down to 8 px from either edge.
  readonly width?: number;
  // Reports the bubble's needed height over the page; defaults to the legacy tab strip channel.
  readonly onBubble?: ((height: number) => void) | undefined;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const maxHeight =
    room === undefined ? BUBBLE_MAX : Math.max(0, Math.min(BUBBLE_MAX, room - GAP - SHADOW));
  const bubble = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = bubble.current;
    if (element === null) return;
    const send = (height: number) => {
      if (onBubble !== undefined) onBubble(height);
      else void window.lazurio.shell.command({ _tag: "Bubble", height });
    };
    const report = () => {
      const height = Math.ceil(element.getBoundingClientRect().bottom) - STRIP_HEIGHT + SHADOW;
      send(height);
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(element);
    element.focus();
    return () => {
      observer.disconnect();
      send(0);
    };
  }, [onBubble]);
  useEffect(() => {
    const away = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return onClose();
      if (bubble.current?.contains(target) === true) return;
      const toggles = `[data-action="${toggle}"], [data-bubble-toggle="${toggle}"]`;
      if (target.closest(toggles) !== null) return;
      onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("pointerdown", away);
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("pointerdown", away);
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose, toggle]);
  // The same width clamps its left edge, so it never reaches past the window's right side.
  const wide = `min(${width}px, calc(100vw - 16px))`;
  const position =
    "end" in place
      ? { right: 8 }
      : {
          left: `clamp(8px, ${place.left}px, calc(100vw - ${wide} - 8px))`,
          right: "auto",
          transformOrigin: "top left",
        };
  return (
    <section
      className="tabs__bubble"
      ref={bubble}
      role="dialog"
      aria-label={title}
      tabIndex={-1}
      data-bubble={name}
      {...(name === "status" ? { "data-status-bubble": "" } : {})}
      style={{ maxHeight, width: wide, ...position }}
    >
      <header>
        <strong>{title}</strong>
        <button
          type="button"
          className="tabs__icon"
          aria-label={closeLabel}
          data-action={`${toggle}-close`}
          onClick={onClose}
        >
          <svg width={13} height={13} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path
              d="M4.5 4.5l7 7M11.5 4.5l-7 7"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </header>
      {children}
    </section>
  );
}
