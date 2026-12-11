import { useCallback, useEffect, useState } from "react";

import type { DownloadNote as DownloadNoteData, ShellView } from "../shared/bridge.ts";

import { Bubble } from "./Bubble.tsx";
import { downloadSentence } from "./downloadSentence.ts";
import { followState } from "./followState.ts";
import { localeOf, messages, type TabsText } from "./messages.ts";
import { StripLabel } from "./StripLabel.tsx";

const icons = {
  back: "M10 3 5 8l5 5",
  forward: "M6 3l5 5-5 5",
  reload: "M13 8a5 5 0 1 1-1.5-3.6M13 3v3h-3",
} as const;

function Icon({ name, size = 16 }: { name: keyof typeof icons; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d={icons[name]}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// A microphone struck through (prototypes-lazurio#179), in the text's colour.
function MicrophoneOff() {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-5.6-1.5M9 9v3a3 3 0 0 0 4.5 2.6M19 11a7 7 0 0 1-1.1 3.8M5 11a7 7 0 0 0 11.3 5.5M12 18v3M3 3l18 18"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

// One sentence about a download a page started (Downloads.ts); clicking a saved download reveals it.
function DownloadNote({
  note,
  text,
  show,
}: {
  note: DownloadNoteData;
  text: TabsText;
  show: () => void;
}) {
  const sentence = downloadSentence(text.download[note.phase], note);
  return (
    <div className="tabs__note" role="status" data-download={note.phase}>
      {note.phase === "saved" ? (
        <button
          type="button"
          className="tabs__note-text"
          aria-label={`${sentence}. ${text.download.show}`}
          onClick={show}
        >
          {sentence}
        </button>
      ) : (
        <span className="tabs__note-text">{sentence}</span>
      )}
    </div>
  );
}

// The unified main window's top bar (round 6 + round 7.3): Back/Forward/Reload when a remote page
// is open, Lazurio's name, the 0248 frame label, microphone-refused notice, download sentence, and
// the strip label with the agent's Stop (StripLabel.tsx), all over ShellBridge (lazurio:shell-*).
export function UnifiedTopBar() {
  const words = messages[localeOf(navigator.language)];
  const text = words.tabs;
  const [shell, setShell] = useState<ShellView | null>(null);
  const [microphoneLeft, setMicrophoneLeft] = useState<number | null>(null);
  const closeMicrophone = useCallback(() => setMicrophoneLeft(null), []);
  if (microphoneLeft !== null && shell !== null && shell.panel.microphone !== true) {
    setMicrophoneLeft(null);
  }
  useEffect(
    () => followState(window.lazurio.shell.subscribe, window.lazurio.shell.getState, setShell),
    [],
  );
  const reportBubble = useCallback((height: number) => {
    void window.lazurio.shell.command({ _tag: "Bubble", height });
  }, []);
  const panelOpen = shell?.panel.open === true;
  const frame = shell?.frame ?? null;
  const download = shell?.download;
  return (
    <div
      className="tabs unified-topbar"
      data-page={panelOpen ? "shown" : "none"}
      data-frame={frame?.tone ?? "none"}
    >
      {panelOpen ? (
        <div className="tabs__nav">
          <button
            type="button"
            className="tabs__icon"
            aria-label={text.back}
            data-action="tab-back"
            disabled={shell.panel.canGoBack !== true}
            onClick={() => void window.lazurio.shell.command({ _tag: "Back" })}
          >
            <Icon name="back" />
          </button>
          <button
            type="button"
            className="tabs__icon"
            aria-label={text.forward}
            data-action="tab-forward"
            disabled={shell.panel.canGoForward !== true}
            onClick={() => void window.lazurio.shell.command({ _tag: "Forward" })}
          >
            <Icon name="forward" />
          </button>
          <button
            type="button"
            className="tabs__icon"
            aria-label={text.reload}
            data-action="tab-reload"
            aria-busy={shell.panel.loading === true}
            onClick={() => void window.lazurio.shell.command({ _tag: "Reload" })}
          >
            <Icon name="reload" />
          </button>
        </div>
      ) : null}
      <div className="unified-topbar__brand">Lazurio</div>
      <div className="tabs__strip">
        {shell?.panel.microphone === true ? (
          <button
            type="button"
            className="tabs__mic"
            aria-label={text.microphone.icon}
            aria-expanded={microphoneLeft !== null}
            data-action="tab-microphone"
            onClick={(event) => {
              const left = event.currentTarget.getBoundingClientRect().left;
              setMicrophoneLeft((open) => (open === null ? left : null));
            }}
          >
            <MicrophoneOff />
          </button>
        ) : null}
      </div>
      {frame === null ? null : (
        <div className="unified-frame" role="note" data-tone={frame.tone}>
          <span className="unified-frame__tag">
            {frame.tone === "red" ? words.frame.serviced : words.frame.shared}
          </span>
          <span className="unified-frame__sep" aria-hidden="true">
            ·
          </span>
          <span className="unified-frame__name">{frame.environment}</span>
        </div>
      )}
      {download === undefined ? null : (
        <DownloadNote
          note={download}
          text={text}
          show={() => void window.lazurio.shell.command({ _tag: "ShowDownload" })}
        />
      )}
      <StripLabel text={words} room={shell?.bubbleRoom} onBubble={reportBubble} />
      {microphoneLeft !== null ? (
        <Bubble
          title={text.microphone.title}
          closeLabel={text.bubble.close}
          room={shell?.bubbleRoom}
          place={{ left: microphoneLeft }}
          toggle="tab-microphone"
          name="microphone"
          onBubble={reportBubble}
          onClose={closeMicrophone}
        >
          <p>{text.microphone.text}</p>
        </Bubble>
      ) : null}
    </div>
  );
}
