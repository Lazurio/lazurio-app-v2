import { useCallback, useEffect, useState } from "react";

import type { DownloadNote as DownloadNoteData, ShellView } from "../shared/bridge.ts";

import { Bubble } from "./Bubble.tsx";
import { downloadSentence } from "./downloadSentence.ts";
import { EnvironmentSwitch } from "./EnvironmentSwitch.tsx";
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

// One sentence while Chat opens a new thread in the switcher's choice, and when it did not
// (main/NativeChatRelay.ts). The Environment's name is filled in one pass, kept exactly as it is.
function ChatOpenNote({
  note,
  text,
}: {
  note: NonNullable<ShellView["chatOpen"]>;
  text: TabsText;
}) {
  const sentence = text.chatOpen[note.phase].replace(/\{environment\}/gu, () => note.environment);
  return (
    <div className="tabs__note" role="status" data-chat-open={note.phase}>
      <span className="tabs__note-text">{sentence}</span>
    </div>
  );
}

// The unified main window's top bar (round 6 + round 7.3): Back/Forward/Reload when a remote page
// is open, Lazurio's name and the Environment switcher (screen 06), the 0248 frame label, notices,
// the strip label with the agent's Stop, and the right panel's toggle, all over ShellBridge.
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
  const chatOpen = shell?.chatOpen;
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
      {shell?.switcher === undefined ? null : (
        <EnvironmentSwitch
          text={words}
          switcher={shell.switcher}
          frame={frame}
          room={shell.bubbleRoom}
          onBubble={reportBubble}
        />
      )}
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
      {chatOpen === undefined ? null : <ChatOpenNote note={chatOpen} text={text} />}
      <StripLabel text={words} room={shell?.bubbleRoom} onBubble={reportBubble} />
      {shell?.panel.toggles === true ? (
        <button
          type="button"
          className="unified-panel-toggle"
          data-action="panel-toggle"
          aria-label={words.panelToggle}
          aria-pressed={panelOpen}
          onClick={() => void window.lazurio.shell.command({ _tag: "PanelToggle" })}
        >
          <svg width={16} height={16} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <rect
              x="2"
              y="2.75"
              width="12"
              height="10.5"
              rx="1.75"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
            />
            <path d="M9.5 3v10" stroke="currentColor" strokeWidth="1.4" />
          </svg>
          <span className="unified-panel-toggle__text" aria-hidden="true">
            {words.panelToggle}
          </span>
        </button>
      ) : null}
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
