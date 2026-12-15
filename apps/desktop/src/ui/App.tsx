import { use, useEffect, useState } from "react";

import { APP_NAME } from "../shared/appName.ts";
import type { AppStatus, DeviceStatus } from "../shared/bridge.ts";

import { AgentDesktopSection } from "./AgentDesktopWindow.tsx";
import { localeOf, messages } from "./messages.ts";
import {
  byControlServerSentence,
  notReadSentence,
  signOutUnfinishedSentence,
  skippedSentence,
} from "./networkSentences.ts";
import { tailnetLabel } from "./tailnetLabel.ts";
import { UpdatesSection } from "./UpdatesSection.tsx";
import { followState } from "./followState.ts";

export function App({ status }: { readonly status: Promise<AppStatus> }) {
  const [current, setCurrent] = useState(use(status));
  const [live, setLive] = useState(false);
  // Every later change comes from the main process. Reading the status once more after
  // subscribing covers a change between the first read and the subscription. From then on the
  // window follows every change (data-status="live", which end-to-end tests wait for).
  useEffect(() => {
    const stop = window.lazurio.onStatus(setCurrent);
    void window.lazurio.status().then((latest) => {
      setCurrent(latest);
      setLive(true);
    });
    return stop;
  }, []);
  // Check for updates in a menu: the Updates section comes into view with the focus, so a screen
  // reader reads what the check found.
  useEffect(
    () =>
      window.lazurio.onShowUpdates(() => {
        const section = document.querySelector<HTMLElement>(".shell__updates");
        section?.scrollIntoView({ block: "start" });
        section?.focus({ preventScroll: true });
      }),
    [],
  );
  // Agent Desktop's state, for its section and for the updates' section: every later change comes
  // from the main process, and reading it once more after subscribing covers a change between.
  const [device, setDevice] = useState<DeviceStatus | null>(null);
  useEffect(() => {
    return followState(window.lazurio.device.subscribe, window.lazurio.device.getState, setDevice);
  }, []);
  const text = messages[localeOf(navigator.language)];
  // Whether an agent holds the computer now, or may (the helper was lost unconfirmed): Agent
  // Desktop's section, with Stop or its warning, then comes first in the column, if it shows.
  const agentWorks = device !== null && device.agent !== null;
  const [copyState, setCopyState] = useState<"copied" | "failed" | null>(null);
  const copyStatus = () => {
    window.lazurio.copyStatus().then(
      () => setCopyState("copied"),
      () => setCopyState("failed"),
    );
  };
  // The sign-in for the person's networks; the app starts again once it has them.
  const [signingIn, setSigningIn] = useState(false);
  const [signInFailed, setSignInFailed] = useState(false);
  // A sign-in elsewhere waits for the return address the person brings from the other browser.
  const [elsewhere, setElsewhere] = useState(false);
  const [returnAddress, setReturnAddress] = useState("");
  const [returnWrong, setReturnWrong] = useState(false);
  // Elsewhere: no browser here opens, the address waits to be copied for another browser.
  const signIn = (inAnotherBrowser = false) => {
    setSigningIn(true);
    setSignInFailed(false);
    setElsewhere(inAnotherBrowser);
    setReturnAddress("");
    setReturnWrong(false);
    (inAnotherBrowser ? window.lazurio.signInElsewhere() : window.lazurio.signIn()).then(
      () => {
        setSigningIn(false);
        setElsewhere(false);
      },
      () => {
        setSigningIn(false);
        setElsewhere(false);
        setSignInFailed(true);
      },
    );
  };
  const finishElsewhere = () => {
    setReturnWrong(false);
    window.lazurio.finishSignInElsewhere(returnAddress).catch(() => setReturnWrong(true));
  };
  const isSigningIn = signingIn || current.signingIn === true;
  const personal = current.tailnetSource === "built-in" || current.tailnetSource === "lazurio-auth";
  const chatSignOut = current.chatSignInRequired === true && current.account !== "signed-out";
  const chatSignIn = current.chatSignInRequired === true && current.account === "signed-out";
  const offersSignIn = (personal && current.account !== "signed-in") || chatSignIn;
  // Agent Desktop shows the account where its helper runs; otherwise the tailnets' section does.
  const showsAccount =
    !chatSignOut &&
    personal &&
    current.account !== "signed-out" &&
    (device === null || device.state === "absent");
  const signOut = () => {
    setSignInFailed(false);
    window.lazurio.signOut().catch(() => setSignInFailed(true));
  };
  return (
    <main
      className="shell"
      data-status={live ? "live" : "initial"}
      data-status-layout={current.statusFullWidth === true ? "full" : "column"}
    >
      <header className="shell__header">
        <div className="shell__title">
          <h1>{APP_NAME}</h1>
          <button
            type="button"
            className="shell__link"
            data-action="status-hide"
            onClick={() => void window.lazurio.setStatusPanel(false)}
          >
            {current.statusFullWidth === true ? text.status.close : text.status.hide}
          </button>
        </div>
        <p className="shell__subtitle">{text.status.title}</p>
        <dl className="shell__facts">
          <dt>{text.version}</dt>
          <dd>{current.appVersion}</dd>
        </dl>
        <div className="shell__copy">
          <button type="button" data-action="status-copy" onClick={copyStatus}>
            {text.status.copy}
          </button>
          {copyState === null ? null : (
            <p className="shell__empty" role="status" data-copy-state={copyState}>
              {copyState === "copied" ? text.status.copied : text.status.copyFailed}
            </p>
          )}
        </div>
      </header>
      {/* While an agent works, or may (the helper was lost unconfirmed), the column shows Agent
          Desktop's section with Stop or its warning first, as in the Agent Desktop window. */}
      {agentWorks ? (
        <AgentDesktopSection
          status={device}
          text={text.device}
          locale={localeOf(navigator.language)}
        />
      ) : null}
      {chatSignOut ? (
        <section className="shell__sign-in" aria-label={text.nativeChat.title} data-chat-sign-in="">
          <h2>{text.nativeChat.title}</h2>
          <p role="status" id="chat-sign-in-hint">
            {text.nativeChat.signInAgain}
          </p>
          <button
            type="button"
            data-action="account-sign-out"
            aria-describedby="chat-sign-in-hint"
            onClick={signOut}
          >
            {text.accountSignOut}
          </button>
        </section>
      ) : null}
      <section aria-label={text.tailnets}>
        <h2>{text.tailnets}</h2>
        {offersSignIn ? (
          <div className="shell__sign-in" data-networks-sign-in={current.account}>
            {/* As under the strip label's "?": with the built-in network joined, the sign-in brings the person's own
                networks; a session from before the directory signed in for no network yet. */}
            <p>
              {chatSignIn
                ? text.nativeChat.signIn
                : current.tailnets.length > 0 || current.networksWaitForSignIn === true
                  ? text.networkBarSteps.ownNetworks
                  : text.networksSignInHint}
            </p>
            <button
              type="button"
              className="shell__primary"
              data-action="networks-sign-in"
              disabled={isSigningIn}
              onClick={() => signIn()}
            >
              {text.networksSignIn}
            </button>
            <button
              type="button"
              className="shell__link"
              data-action="networks-sign-in-elsewhere"
              disabled={isSigningIn}
              onClick={() => signIn(true)}
            >
              {text.networksSignInElsewhere}
            </button>
            {current.signInCopyable === true ? (
              <button
                type="button"
                className="shell__link"
                data-action="networks-copy-sign-in"
                onClick={() => void window.lazurio.copySignIn().catch(() => setSignInFailed(true))}
              >
                {text.networkBarSteps.copy}
              </button>
            ) : null}
            {isSigningIn && !elsewhere ? (
              <p className="shell__signing-in" role="status" data-networks-signing-in="">
                {text.networkBarSteps.signingIn}
              </p>
            ) : null}
            {elsewhere && signingIn ? (
              <form
                className="shell__elsewhere"
                data-sign-in-elsewhere=""
                onSubmit={(event) => {
                  event.preventDefault();
                  finishElsewhere();
                }}
              >
                <p>{text.networksSignInElsewhereSteps}</p>
                <label>
                  {text.networksSignInElsewhereField}
                  <input
                    type="url"
                    name="return-address"
                    value={returnAddress}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setReturnAddress(event.target.value)}
                  />
                </label>
                <button
                  type="submit"
                  data-action="networks-finish-sign-in"
                  disabled={returnAddress === ""}
                >
                  {text.networksSignInElsewhereFinish}
                </button>
                {returnWrong ? (
                  <p role="alert" data-return-wrong="">
                    {text.networksSignInElsewhereWrong}
                  </p>
                ) : null}
              </form>
            ) : null}
          </div>
        ) : null}
        {showsAccount ? (
          <div className="shell__account" data-app-account={current.account}>
            <span>{text.accountSignedIn}</span>
            <button
              type="button"
              className="shell__link"
              data-action="account-sign-out"
              onClick={signOut}
            >
              {text.accountSignOut}
            </button>
          </div>
        ) : null}
        {current.signOutUnrevoked === undefined ? null : (
          <p className="shell__reason shell__problem" role="alert" data-sign-out-unrevoked>
            {signOutUnfinishedSentence(current.signOutUnrevoked, text)}
          </p>
        )}
        {current.signOutUnrevoked !== undefined ? null : signInFailed ? (
          <p className="shell__reason shell__problem" role="alert">
            {text.networksSignInFailed}
          </p>
        ) : null}
        {current.networksProblem === null ? null : (
          <p
            className="shell__reason shell__problem"
            data-networks-problem={current.networksProblem.code}
          >
            {notReadSentence(current.networksProblem, text)}
          </p>
        )}
        {current.networksSkipped.length === 0 ? null : (
          <p className="shell__reason" data-networks-skipped="">
            {skippedSentence(current.networksSkipped, text)}
          </p>
        )}
        {current.networksByControlServer.length === 0 ? null : (
          <p className="shell__reason" data-networks-by-control-server="">
            {byControlServerSentence(current.networksByControlServer, text)}
          </p>
        )}
        {current.networkMissing &&
        current.tailnets.length === 0 &&
        current.networksWaitForSignIn !== true ? (
          <p className="shell__reason" data-network-missing="">
            {text.networkMissing}
          </p>
        ) : current.tailnets.length === 0 ? (
          <p className="shell__empty">{text.noTailnets}</p>
        ) : (
          <ul className="shell__helpers">
            {current.tailnets.map((tailnet) => {
              const label = tailnetLabel(tailnet, text);
              return (
                <li
                  key={tailnet.tailnet}
                  data-tailnet={tailnet.tailnet}
                  data-state={tailnet.state}
                  data-reason={tailnet.state === "stopped" ? tailnet.reason : undefined}
                >
                  <span>{tailnet.tailnet}</span>
                  <span className="shell__state">{label.state}</span>
                  {label.detail === undefined ? null : (
                    <div className="shell__reason">
                      <p>{label.detail.text}</p>
                      {label.detail.files?.map((file) => (
                        <code key={file} className="shell__file">
                          {file}
                        </code>
                      ))}
                      {label.detail.after === undefined ? null : <p>{label.detail.after}</p>}
                    </div>
                  )}
                  {/* The sign-in address, for a person who finishes the sign-in elsewhere: it
                      reaches only the clipboard, never this window. */}
                  {tailnet.state === "needs-login" && tailnet.canCopySignIn ? (
                    <div className="shell__copy shell__sign-in">
                      <button
                        type="button"
                        data-action="tailnet-copy-sign-in"
                        onClick={() => void window.lazurio.copyTailnetSignIn(tailnet.tailnet)}
                      >
                        {text.browser.copy}
                      </button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
      <UpdatesSection
        updates={current.updates}
        appVersion={current.appVersion}
        text={text.updates}
        deviceUnreachable={device?.state === "lost"}
      />
      {/* Otherwise Agent Desktop lives in its own window (DevicePanel.ts). */}
      {device === null || device.state === "absent" || agentWorks ? null : (
        <section aria-label={text.device.title} className="shell__device">
          <h2>{text.device.title}</h2>
          <button
            type="button"
            className="shell__link"
            data-action="device-open-window"
            onClick={() => void window.lazurio.device.openWindow()}
          >
            {text.device.openWindow}
          </button>
        </section>
      )}
      <details className="shell__details" data-details="">
        <summary>{text.status.details}</summary>
        <dl className="shell__facts">
          <dt>{text.generation}</dt>
          <dd>{current.generation}</dd>
        </dl>
        {/* A running node's addresses in its network, which only a technical look needs. */}
        {current.tailnets.some((tailnet) => tailnet.state === "running") ? (
          <section aria-label={text.addresses}>
            <h3>{text.addresses}</h3>
            <ul className="shell__helpers">
              {current.tailnets.flatMap((tailnet) =>
                tailnet.state === "running"
                  ? [
                      <li key={tailnet.tailnet} data-tailnet-addresses={tailnet.tailnet}>
                        <span>{tailnet.tailnet}</span>
                        {tailnet.addresses.map((address) => (
                          <span key={address} className="shell__detail">
                            {address}
                          </span>
                        ))}
                      </li>,
                    ]
                  : [],
              )}
            </ul>
          </section>
        ) : null}
        <section aria-label={text.helpers}>
          <h3>{text.helpers}</h3>
          <ul className="shell__helpers">
            {current.helpers.map((helper) => (
              <li key={helper.name} data-helper={helper.name} data-state={helper.state}>
                <span>{helper.name}</span>
                <span className="shell__state">
                  {helper.state === "ready" ? text.ready : text.failed}
                </span>
                {helper.state === "ready" ? (
                  <span className="shell__detail">{helper.version}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      </details>
    </main>
  );
}
