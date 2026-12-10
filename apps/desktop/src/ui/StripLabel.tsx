import { useCallback, useEffect, useState, type ReactNode } from "react";

import {
  stripLabelOf,
  updateBarAction,
  updateLabelShown,
  workingAgent,
} from "../shared/agentBar.ts";
import type { DeviceStatus } from "../shared/bridge.ts";
import { networkBarShown, offersSignIn, type NetworkBarStep } from "../shared/networkBar.ts";
import { Bubble } from "./Bubble.tsx";
import type { Text } from "./messages.ts";
import { networkBubbleSentence } from "./networkSentences.ts";
import { signInLabel, useNetworkSignIn } from "./networkSignIn.ts";
import { labelNamesFailed, readableNow, updateNoteOf } from "./updateNote.ts";
import { followState } from "./followState.ts";

// The label at the end of the tab strip (variant B of the window's messages, prototypes-lazurio#179):
// one state, its one action and "?" for the bubble "Status" with every message, one thing at a
// time (stripLabelOf). In a narrow strip the action stands for the state.

const help = (text: Text, open: boolean, onClick: () => void) => (
  <button
    type="button"
    className="tabs__icon"
    aria-label={text.tabs.label.help}
    aria-expanded={open}
    data-action="status-bubble"
    onClick={onClick}
  >
    <svg width={16} height={16} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M6.3 6.2a1.8 1.8 0 1 1 2.5 1.7c-.5.2-.8.6-.8 1.1v.3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <circle cx="8" cy="11.4" r=".9" fill="currentColor" />
    </svg>
  </button>
);

const networkState = (step: NetworkBarStep, failed: boolean, text: Text): string => {
  const words = text.tabs.label;
  if (failed) return words.signInFailed;
  switch (step) {
    case "sign-out-unfinished":
      return text.networkBarSteps.signOutUnfinished;
    case "other-account":
      return text.networkBarSteps.otherAccount;
    case "sign-in":
    case "sign-in-again":
      return words.notSignedIn;
    case "reading":
      return words.reading;
    case "not-read":
      return words.notRead;
    case "skipped":
      return words.skipped;
    case "empty":
      return words.empty;
    case "help":
      return words.notSetUp;
  }
};

export function StripLabel({
  text,
  room,
  onBubble,
}: {
  readonly text: Text;
  readonly room?: number | undefined;
  readonly onBubble?: ((height: number) => void) | undefined;
}) {
  const [device, setDevice] = useState<DeviceStatus | null>(null);
  const network = useNetworkSignIn();
  const [stopping, setStopping] = useState(false);
  const [stopFailed, setStopFailed] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    return followState(window.lazurio.device.subscribe, window.lazurio.device.getState, setDevice);
  }, []);
  const words = text.tabs.label;
  const kind = stripLabelOf(device, network.status);
  // With nothing left to say the label goes, and its bubble with it (adjusted while rendering).
  const [seenKind, setSeenKind] = useState(kind);
  if (seenKind !== kind) {
    setSeenKind(kind);
    if (kind === "none") setOpen(false);
  }
  const close = useCallback(() => setOpen(false), []);
  const toggle = () => setOpen((shown) => !shown);
  const agent = workingAgent(device);
  const stopAgent = () => {
    setStopping(true);
    setStopFailed(false);
    window.lazurio.device
      .stop()
      .catch(() => setStopFailed(true))
      .finally(() => setStopping(false));
  };
  const step = network.step;
  // Another account than last time: sign out and sign in again. The strip says it short, the
  // bubble in full.
  const otherAccountButton = (words: ReactNode) => (
    <button
      type="button"
      className="tabs__action tabs__action--primary"
      data-action="account-sign-in-again"
      onClick={() => void window.lazurio.signOut().then(() => network.signIn())}
    >
      {words}
    </button>
  );
  // While the sign-in waits in the browser, only its address can be copied, once it has one.
  const networkActionFor = (compact: boolean): ReactNode => {
    if (step === undefined) return null;
    if (network.signingIn) {
      if (network.status?.signInCopyable !== true) return null;
      const wideLabel =
        network.copied === "copied"
          ? text.networkBarSteps.copied
          : network.copied === "failed"
            ? text.networkBarSteps.copyFailed
            : text.networkBarSteps.copy;
      const narrowLabel =
        network.copied === "copied"
          ? text.networkBarSteps.copied
          : network.copied === "failed"
            ? text.networkBarSteps.copyFailedShort
            : text.networkBarSteps.copyShort;
      return (
        <button
          type="button"
          className="tabs__action"
          data-action="networks-copy-sign-in"
          aria-label={compact ? wideLabel : undefined}
          onClick={network.copySignIn}
        >
          {compact ? (
            <>
              <span className="tabs__wide">{wideLabel}</span>
              <span className="tabs__narrow">{narrowLabel}</span>
            </>
          ) : (
            wideLabel
          )}
        </button>
      );
    }
    if (step === "other-account") {
      return otherAccountButton(text.networkBarSteps.otherAccountActionShort);
    }
    if (offersSignIn(step)) {
      return (
        <button
          type="button"
          className="tabs__action tabs__action--primary"
          data-action="networks-sign-in"
          onClick={network.signIn}
        >
          {signInLabel(step, network.failed, text, "short")}
        </button>
      );
    }
    return null;
  };
  const networkAction = networkActionFor(true);
  const status = network.status;
  const installs = status !== undefined && updateBarAction(status) === "install";
  const installButton = (
    <button
      type="button"
      className="tabs__action"
      data-action="update-install"
      onClick={() => void window.lazurio.installUpdate()}
    >
      {words.install}
    </button>
  );
  const label = labelOf();
  if (label === null) return null;
  return (
    <>
      {label}
      {open ? (
        <Bubble
          title={text.tabs.bubble.title}
          closeLabel={text.tabs.bubble.close}
          room={room}
          place={{ end: true }}
          toggle="status-bubble"
          name="status"
          onBubble={onBubble}
          onClose={close}
        >
          {bubbleItems()}
        </Bubble>
      ) : null}
    </>
  );

  function bubbleItems(): ReactNode {
    const bubble = text.tabs.bubble;
    const items: Array<ReactNode> = [];
    if (agent !== null) {
      items.push(
        <li key="agent" data-tone="agent" data-bubble-item="agent">
          <strong>{bubble.agentTitle}</strong>
          <p>{bubble.agentText.replace("{label}", agent.label)}</p>
          <button
            type="button"
            className="tabs__action tabs__action--danger"
            disabled={stopping}
            onClick={stopAgent}
          >
            {words.stop}
          </button>
        </li>,
      );
    }
    if (status !== undefined && step !== undefined && networkBarShown(status)) {
      items.push(
        <li key="network" data-bubble-item="network">
          <strong>{bubble.networkTitle}</strong>
          <p>
            {!network.signingIn && step === "other-account"
              ? text.networkBarSteps.otherAccountHelp.replace(
                  "{name}",
                  status.otherAccount === undefined || status.otherAccount === ""
                    ? "?"
                    : status.otherAccount,
                )
              : networkBubbleSentence(step, network, status, text)}
          </p>
          {step === "other-account" ? (
            <>
              {otherAccountButton(text.networkBarSteps.otherAccountAction)}
              <button
                type="button"
                className="tabs__action"
                data-action="account-notice-dismiss"
                onClick={() => void window.lazurio.dismissOtherAccount()}
              >
                {text.networkBarSteps.otherAccountDismiss}
              </button>
            </>
          ) : (
            networkActionFor(false)
          )}
          <button
            type="button"
            className="tabs__link"
            data-action="network-help"
            onClick={() => void window.lazurio.showNetworkHelp()}
          >
            {bubble.whatToDo}
          </button>
        </li>,
      );
    }
    if (status !== undefined && updateLabelShown(status)) {
      const update = updateOf(status);
      items.push(
        <li key="update" data-bubble-item="update">
          <strong>{bubble.updateTitle}</strong>
          <SaysFailure failed={status.updateWaits !== null} as="p">
            {update.sentence}
          </SaysFailure>
          {installs ? installButton : null}
        </li>,
      );
    }
    return (
      <>
        {items.length === 0 ? (
          <p className="tabs__bubble-ok">{bubble.ok}</p>
        ) : (
          <ul className="tabs__bubble-items">{items}</ul>
        )}
        {/* The app's status says the rest; once it is open, an update's label has said its part. */}
        <button
          type="button"
          className="tabs__link"
          data-action="status-show"
          onClick={() => {
            setOpen(false);
            void window.lazurio
              .setStatusPanel(true)
              .then(() =>
                status?.updateWaits == null ? undefined : window.lazurio.dismissUpdateWaits(),
              );
          }}
        >
          {bubble.appStatus}
        </button>
      </>
    );
  }

  function updateOf(current: NonNullable<typeof status>) {
    return updateNoteOf(current, text);
  }

  function labelOf(): ReactNode {
    if (kind === "agent") {
      return (
        <div
          className="tabs__label"
          data-tone="agent"
          data-strip-label="agent"
          data-stop-failed={stopFailed}
          role="status"
        >
          {/* A stop that failed shows in every width: the agent may still be at work. */}
          <span
            className="tabs__state"
            data-agent-environment={agent?.environmentId}
            {...(stopFailed ? { role: "alert" } : {})}
          >
            <span className="tabs__state-dot" aria-hidden="true" />
            <span
              className="tabs__state-text"
              aria-label={stopFailed ? words.stopFailed : words.agent}
            >
              {stopFailed ? words.stopFailed : words.agent}
            </span>
          </span>
          <button
            type="button"
            className="tabs__action tabs__action--danger"
            data-action="device-stop"
            disabled={stopping}
            onClick={stopAgent}
          >
            <span className="tabs__wide">{words.stop}</span>
            <span className="tabs__narrow">{words.stopAgent}</span>
          </button>
          {help(text, open, toggle)}
        </div>
      );
    }
    if (kind === "network" && step !== undefined) {
      const action = networkAction;
      // Another account, or a sign-out not finished: a narrow strip names the reason instead.
      const reasonFirst =
        !network.signingIn && (step === "other-account" || step === "sign-out-unfinished");
      return (
        <div
          className="tabs__label"
          data-tone="attention"
          data-strip-label="network"
          data-network-step={step}
          data-has-action={action !== null}
          role="status"
        >
          <span className="tabs__state">
            <span className="tabs__state-dot" aria-hidden="true" />
            <span
              className="tabs__state-text"
              aria-label={
                network.signingIn ? words.signingIn : networkState(step, network.failed, text)
              }
            >
              {network.signingIn ? words.signingIn : networkState(step, network.failed, text)}
            </span>
          </span>
          {reasonFirst ? <span className="tabs__wide">{action}</span> : action}
          {reasonFirst ? (
            // Below 560 px one button names the reason and only opens the bubble, where the
            // sentence and its action are; it signs no one in or out by itself.
            <button
              type="button"
              className="tabs__action tabs__narrow"
              data-action="status-reason"
              data-bubble-toggle="status-bubble"
              aria-expanded={open}
              aria-haspopup="dialog"
              onClick={toggle}
            >
              <span className="tabs__state-dot" aria-hidden="true" />
              {step === "other-account"
                ? text.networkBarSteps.otherAccountActionNarrow
                : text.networkBarSteps.signOutUnfinishedActionNarrow}
              {/* A small arrow: the button opens something, it does not act. */}
              <span aria-hidden="true"> ▾</span>
            </button>
          ) : null}
          <span className={reasonFirst ? "tabs__wide tabs__help" : "tabs__help"}>
            {help(text, open, toggle)}
          </span>
        </div>
      );
    }
    if (kind === "update" && status !== undefined) {
      const update = updateOf(status);
      return (
        <div
          className="tabs__label"
          data-tone="attention"
          data-strip-label="update"
          data-update-reason={update.reason}
          data-has-action={installs}
          role="status"
        >
          <SaysFailure
            failed={labelNamesFailed(update, status.updateWaits)}
            as="span"
            className="tabs__state"
          >
            <span className="tabs__state-dot" aria-hidden="true" />
            <span
              className="tabs__state-text"
              aria-label={words.version.replace("{version}", update.version)}
            >
              {words.version.replace("{version}", update.version)}
            </span>
          </SaysFailure>
          {installs ? installButton : null}
          {help(text, open, toggle)}
        </div>
      );
    }
    return null;
  }
}

// Text that says the update that did not install. Once the person can read it, in a visible page
// and not hidden by the narrow strip's style, the app counts the failure as seen; a hidden window
// does not count, and the next show, resize or change tries again.
function SaysFailure(props: {
  readonly failed: boolean;
  readonly as: "p" | "span";
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const { failed } = props;
  useEffect(() => {
    if (!failed || element === null) return;
    let asking = false;
    let counted = false;
    const check = () => {
      if (asking || counted || !readableNow(document, element)) return;
      asking = true;
      void window.lazurio
        .updateWaitsShown()
        .then((done) => {
          counted = done;
        })
        .finally(() => {
          asking = false;
        });
    };
    check();
    const resized = new ResizeObserver(check);
    resized.observe(document.documentElement);
    document.addEventListener("visibilitychange", check);
    return () => {
      resized.disconnect();
      document.removeEventListener("visibilitychange", check);
    };
  }, [failed, element]);
  return props.as === "p" ? (
    <p ref={setElement} className={props.className}>
      {props.children}
    </p>
  ) : (
    <span ref={setElement} className={props.className}>
      {props.children}
    </span>
  );
}
