import { useCallback, useEffect, useState } from "react";

import type { TabsView } from "../shared/bridge.ts";
import { Bubble } from "./Bubble.tsx";
import { downloadSentence } from "./downloadSentence.ts";
import { followState } from "./followState.ts";
import { localeOf, messages, type TabsText } from "./messages.ts";
import { StripLabel } from "./StripLabel.tsx";

// The main window's top bar (?view=tabs): Back, Forward, Reload, an optional microphone-refused
// notice, the download sentence, and the status label (StripLabel.tsx). Without a page the strip
// says so and keeps its label.

// Small line icons in the text's colour, 16 px.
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

// The sentence about a download, cut to one line with the folder first. Once the file is there,
// the sentence shows it in its folder, where its whole name is.
function DownloadNote({
  note,
  text,
  show,
}: {
  note: NonNullable<TabsView["download"]>;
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

export function TabStrip() {
  const [view, setView] = useState<TabsView | null>(null);
  // Left offset for the microphone-refused bubble when open.
  const [microphoneLeft, setMicrophoneLeft] = useState<number | null>(null);
  const closeMicrophone = useCallback(() => setMicrophoneLeft(null), []);
  // Close the microphone bubble once the page navigates away or no longer has a refusal.
  if (microphoneLeft !== null && view !== null && view.microphone !== true) {
    setMicrophoneLeft(null);
  }
  useEffect(() => {
    return followState(window.lazurio.tabs.subscribe, window.lazurio.tabs.getState, setView);
  }, []);
  const words = messages[localeOf(navigator.language)];
  const text = words.tabs;
  const command = window.lazurio.tabs.command;
  if (view === null) return <div className="tabs" />;
  if (!view.hasPage) {
    return (
      <div className="tabs" data-page="none">
        <div className="tabs__nav">
          <button type="button" className="tabs__icon" aria-label={text.back} disabled>
            <Icon name="back" />
          </button>
          <button type="button" className="tabs__icon" aria-label={text.forward} disabled>
            <Icon name="forward" />
          </button>
          <button type="button" className="tabs__icon" aria-label={text.reload} disabled>
            <Icon name="reload" />
          </button>
        </div>
        <p className="tabs__none">{text.noPage}</p>
        <StripLabel text={words} room={view.bubbleRoom} />
      </div>
    );
  }
  return (
    <div className="tabs">
      <div className="tabs__nav">
        <button
          type="button"
          className="tabs__icon"
          aria-label={text.back}
          data-action="tab-back"
          disabled={!view.canGoBack}
          onClick={() => void command({ _tag: "Back" })}
        >
          <Icon name="back" />
        </button>
        <button
          type="button"
          className="tabs__icon"
          aria-label={text.forward}
          data-action="tab-forward"
          disabled={!view.canGoForward}
          onClick={() => void command({ _tag: "Forward" })}
        >
          <Icon name="forward" />
        </button>
        <button
          type="button"
          className="tabs__icon"
          aria-label={text.reload}
          data-action="tab-reload"
          aria-busy={view.loading}
          onClick={() => void command({ _tag: "Reload" })}
        >
          <Icon name="reload" />
        </button>
      </div>
      <div className="tabs__strip">
        {view.microphone === true ? (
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
      {view.download === undefined ? null : (
        <DownloadNote
          note={view.download}
          text={text}
          show={() => void command({ _tag: "ShowDownload" })}
        />
      )}
      <StripLabel text={words} room={view.bubbleRoom} />
      {microphoneLeft !== null ? (
        <Bubble
          title={text.microphone.title}
          closeLabel={text.bubble.close}
          room={view.bubbleRoom}
          place={{ left: microphoneLeft }}
          toggle="tab-microphone"
          name="microphone"
          onClose={closeMicrophone}
        >
          <p>{text.microphone.text}</p>
        </Bubble>
      ) : null}
    </div>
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
