import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import { useEffect, useRef, useState } from "react";

import type {
  DevicePermissionKind,
  DevicePermissions,
  DeviceStatus,
  DeviceSwitchStatus,
  PermissionGuideAnswer,
} from "../shared/bridge.ts";
import { environmentName, namedEnvironment } from "../shared/environmentName.ts";
import { permissionStep } from "../shared/macPermissions.ts";
import {
  problemCode,
  problemKey,
  problemRetries,
  problemTime,
  rowState,
  rowStateWord,
} from "./deviceLabel.ts";
import type { DeviceText, Locale } from "./messages.ts";

// Agent Desktop's panel "This computer" (docs/adr/0006, the approved GEN4 prototype): the agent at
// work with Stop, the Environments with their switches, and the account at the foot. On the
// surface only data, state and actions; what they mean sits behind "?". Pure: the window passes
// the bridge's calls, the fixtures pass nothing that acts (AgentDesktopFixtures).

export interface AgentDesktopActions {
  readonly setSwitch: (origin: string, on: boolean) => Promise<void>;
  readonly addEnvironment: (origin: string) => Promise<void>;
  readonly removeEnvironment: (origin: string) => Promise<void>;
  readonly signOut: () => Promise<void>;
  readonly stop: () => Promise<void>;
  readonly openPermissionSettings: (kind: DevicePermissionKind) => Promise<void>;
  readonly askScreenRecording: () => Promise<void>;
  readonly checkScreenCapture: () => Promise<void>;
  readonly answerPermissionGuide: (answer: PermissionGuideAnswer) => Promise<void>;
  readonly restartApp: () => Promise<void>;
  // Copies the address of the account's sign-in under way; the main process writes it.
  readonly copySignIn: () => Promise<void>;
}

function Help({ label, children }: { readonly label: string; readonly children: string }) {
  return (
    <details className="ad__help">
      <summary aria-label={label}>?</summary>
      <p>{children}</p>
    </details>
  );
}

// An Environment's mark: its initial on a colour its name always gives.
function Badge({ name }: { readonly name: string }) {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 360;
  return (
    <span className="ad__badge" style={{ background: `hsl(${hash} 52% 44%)` }} aria-hidden="true">
      {name.charAt(0).toUpperCase()}
    </span>
  );
}

// Text that copies itself with the button beside it, without a clipboard permission.
function Copyable({ text, value }: { readonly text: DeviceText; readonly value: string }) {
  const [copied, setCopied] = useState(false);
  const area = useRef<HTMLPreElement>(null);
  const copy = () => {
    const node = area.current;
    const selection = window.getSelection();
    if (node === null || selection === null) return;
    const range = document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
    setCopied(document.execCommand("copy"));
    selection.removeAllRanges();
  };
  return (
    <div className="ad__copyable">
      <pre ref={area}>{value}</pre>
      <button type="button" className="ad__quiet" data-action="device-copy" onClick={copy}>
        {copied ? text.copied : text.copy}
      </button>
    </div>
  );
}

// The time now, again every minute: whether a problem's time needs its date changes at midnight.
const nowMillis = () => DateTime.toEpochMillis(DateTime.nowUnsafe());
function useMinuteClock(): number {
  const [now, setNow] = useState(nowMillis);
  useEffect(() => {
    const ticking = Effect.runFork(
      Effect.sync(() => setNow(nowMillis())).pipe(Effect.repeat(Schedule.spaced("1 minute"))),
    );
    return () => {
      Effect.runFork(Fiber.interrupt(ticking));
    };
  }, []);
  return now;
}

function Problem({
  entry,
  text,
  locale,
  now,
  onRetry,
}: {
  readonly entry: DeviceSwitchStatus;
  readonly text: DeviceText;
  readonly locale: Locale;
  readonly now: number;
  readonly onRetry: () => void;
}) {
  if (entry.switch.phase !== "off" || entry.switch.problem === null) return null;
  const problem = entry.switch.problem;
  const at = entry.switch.at;
  const key = problemKey(problem);
  const code = problemCode(problem);
  const paired = key === "agentDesktopPaired";
  // Lazurio not letting this account connect is no error: it says that quietly, without a time,
  // as nothing on this computer changes it. Only for `forbidden` the app does not know why.
  const notOn = key === "notPermitted" || key === "notMember";
  return (
    <div
      className="ad__problem"
      role={notOn ? "status" : "alert"}
      data-switch-problem={code}
      data-quiet={notOn}
    >
      <p className="ad__problem-text">
        {key === "notPermitted" ? `${text.problems[key]} ${text.whyAdmin}` : text.problems[key]}
      </p>
      {/* The outcome of the last attempt: its cause may be gone since, until the next one. */}
      {at === undefined || notOn ? null : (
        <p className="ad__problem-when" data-switch-problem-at={at}>
          <time dateTime={DateTime.formatIso(DateTime.makeUnsafe(at))}>
            {text.asOf.replace("{time}", problemTime(at, now, locale))}
          </time>
        </p>
      )}
      {paired ? (
        <details className="ad__fix" data-switch-fix="">
          <summary>{text.howToFix}</summary>
          <ol>
            {text.pairedSteps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </details>
      ) : problemRetries(problem) ? (
        <button type="button" className="ad__quiet" data-action="device-retry" onClick={onRetry}>
          {text.retry}
        </button>
      ) : null}
      <details className="ad__technical">
        <summary>{text.technical}</summary>
        <Copyable
          text={text}
          value={`${text.problemDetails[key]}\n${text.code.replace("{code}", code)}\n${entry.origin}`}
        />
      </details>
    </div>
  );
}

// Under a switch that waits for the account's sign-in in the default browser: its address, for
// another browser or profile on this computer, whose return reaches the app here too.
function SignInElsewhere({
  text,
  actions,
}: {
  readonly text: DeviceText;
  readonly actions: AgentDesktopActions;
}) {
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
  return (
    <div className="ad__sign-in-elsewhere" data-sign-in-elsewhere="">
      <p>{text.signInElsewhere}</p>
      <button
        type="button"
        className="ad__quiet"
        data-action="device-copy-sign-in"
        onClick={() =>
          actions.copySignIn().then(
            () => setCopied("yes"),
            () => setCopied("failed"),
          )
        }
      >
        {copied === "yes" ? text.copied : copied === "failed" ? text.copyFailed : text.copyAddress}
      </button>
    </div>
  );
}

function EnvironmentRow({
  entry,
  text,
  locale,
  now,
  actions,
  onFailure,
  signInCopyable,
}: {
  readonly entry: DeviceSwitchStatus;
  readonly signInCopyable: boolean;
  readonly text: DeviceText;
  readonly locale: Locale;
  readonly now: number;
  readonly actions: AgentDesktopActions;
  readonly onFailure: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const { name, organization } = namedEnvironment(entry.origin, entry);
  const state = rowState(entry);
  // On in every phase but Off; while it stops, or when nobody knows, it takes no click.
  // On while it works, and while the person's consent lasts although it is off with a problem: a
  // click then revokes that consent instead of trying again.
  const on = entry.switch.phase !== "off" || entry.consent === true;
  const settled = entry.switch.phase !== "stopping" && entry.switch.phase !== "unknown";
  const act = (call: () => Promise<void>) => {
    setBusy(true);
    call()
      .catch(onFailure)
      .finally(() => setBusy(false));
  };
  return (
    <li
      className="ad__env"
      data-device-switch={entry.origin}
      data-switch-phase={entry.switch.phase}
      data-state={entry.channel.state}
    >
      <div className="ad__env-row">
        <Badge name={name} />
        <span className="ad__env-name">
          <strong>{name}</strong>
          {organization === null ? null : <small>{organization}</small>}
        </span>
        {/* An agent at work says so in the main window's strip, with Stop; the row repeats nothing. */}
        {state === "working" ? null : (
          <span className="ad__state" data-row-state={state}>
            <span className="ad__dot" data-state={state} aria-hidden="true" />
            {rowStateWord(state, text)}
          </span>
        )}
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label={text.switchLabel.replace("{name}", name)}
          className="ad__switch"
          disabled={busy || !settled}
          data-action="device-switch"
          onClick={() => act(() => actions.setSwitch(entry.origin, !on))}
        />
      </div>
      <Problem
        entry={entry}
        text={text}
        locale={locale}
        now={now}
        onRetry={() => act(() => actions.setSwitch(entry.origin, true))}
      />
      {entry.switch.phase === "signing-in" && signInCopyable ? (
        <SignInElsewhere text={text} actions={actions} />
      ) : null}
      <details className="ad__more">
        <summary aria-label={text.more} data-action="device-more">
          ⋯
        </summary>
        <div className="ad__menu">
          <p>
            <span>{text.address}</span>
            <code>{entry.host}</code>
          </p>
          <button
            type="button"
            className="ad__quiet ad__danger"
            disabled={busy || !settled}
            data-action="device-remove"
            onClick={() => act(() => actions.removeEnvironment(entry.origin))}
          >
            {text.remove}
          </button>
        </div>
      </details>
    </li>
  );
}

// macOS's permissions (docs/adr/0006, point 6): the first start's offer, then one step at a time
// with at most one main button, and the help for a missing row or one kept for another build folded
// away. While macOS's own question may be on the screen, the window's ways are only a fallback.
function Permissions({
  permissions,
  text,
  onAnswer,
  onOpen,
  onAsk,
  onCheck,
  onRestart,
}: {
  readonly permissions: DevicePermissions;
  readonly text: DeviceText["permissions"];
  readonly onAnswer: (answer: PermissionGuideAnswer) => void;
  readonly onOpen: (kind: DevicePermissionKind) => void;
  readonly onAsk: () => void;
  readonly onCheck: () => void;
  readonly onRestart: () => void;
}) {
  const step = permissionStep(permissions);
  if (step.action === "none") return null;
  const open = (kind: DevicePermissionKind, className: string) => (
    <button
      type="button"
      className={className}
      data-action="device-open-settings"
      data-permission={kind}
      onClick={() => onOpen(kind)}
    >
      {text.open}
    </button>
  );
  const body = (() => {
    switch (step.action) {
      case "offer":
        return (
          <>
            <p className="ad__perm-title">{text.offerTitle}</p>
            <p className="ad__perm-text">{text.offerText}</p>
            <div className="ad__perm-actions">
              <button
                type="button"
                className="ad__primary"
                data-action="device-guide-start"
                onClick={() => onAnswer("start")}
              >
                {text.offerStart}
              </button>
              <button
                type="button"
                className="ad__quiet"
                data-action="device-guide-later"
                onClick={() => onAnswer("later")}
              >
                {text.offerLater}
              </button>
            </div>
          </>
        );
      case "capture-check":
        return (
          <>
            <p className="ad__perm-step">{text.step.replace("{n}", "3")}</p>
            <p className="ad__perm-title">{text.captureTitle}</p>
            <p className="ad__perm-text">{text.captureText}</p>
            {step.phase === "checking" ? (
              <p className="ad__perm-text" data-permission-capture="checking">
                {text.captureChecking}
              </p>
            ) : null}
            {step.phase === "failed" ? (
              <p className="ad__perm-text" role="alert" data-permission-capture="failed">
                {text.captureFailed}
              </p>
            ) : null}
            <button
              type="button"
              className="ad__primary"
              data-action="device-check-capture"
              disabled={step.phase === "checking"}
              onClick={onCheck}
            >
              {text.captureTry}
            </button>
          </>
        );
      case "done":
        return (
          <>
            <p className="ad__perm-title">{text.doneTitle}</p>
            <p className="ad__perm-text">{text.doneText}</p>
            <button
              type="button"
              className="ad__primary"
              data-action="device-guide-done"
              onClick={() => onAnswer("done")}
            >
              {text.done}
            </button>
          </>
        );
      case "accessibility":
        return (
          <>
            <p className="ad__perm-step">{text.step.replace("{n}", "1")}</p>
            <p className="ad__perm-title">{text.accessibilityTitle}</p>
            <p className="ad__perm-text">{text.accessibilityText}</p>
            {open("accessibility", "ad__primary")}
          </>
        );
      case "screen-ask":
        return (
          <>
            <p className="ad__perm-step">{text.step.replace("{n}", "2")}</p>
            <p className="ad__perm-title">{text.screenTitle}</p>
            <p className="ad__perm-text">{text.screenAskText}</p>
            <button
              type="button"
              className="ad__primary"
              data-action="device-ask-screen"
              onClick={onAsk}
            >
              {text.continue}
            </button>
          </>
        );
      case "screen-asked":
        return (
          <>
            <p className="ad__perm-step">{text.step.replace("{n}", "2")}</p>
            <p className="ad__perm-title">{text.screenTitle}</p>
            {step.questionShown ? (
              <p className="ad__perm-text" data-permission-question="">
                {text.screenQuestion}
              </p>
            ) : null}
            <p className="ad__perm-text">{text.screenAskedText}</p>
            {step.questionShown ? (
              <p className="ad__perm-fallback" data-permission-fallback="no-question">
                {text.noQuestion} {open("screen", "ad__quiet")}
              </p>
            ) : (
              open("screen", "ad__primary")
            )}
            <p className="ad__perm-fallback" data-permission-fallback="later">
              {text.choseLater}{" "}
              <button
                type="button"
                className="ad__quiet"
                data-action="device-restart"
                onClick={onRestart}
              >
                {text.restart}
              </button>
            </p>
          </>
        );
    }
  })();
  const stepShown =
    step.action === "accessibility" ||
    step.action === "screen-ask" ||
    step.action === "screen-asked" ||
    step.action === "capture-check";
  return (
    <div
      className="ad__perms"
      role="group"
      aria-label={text.label}
      data-device-permissions={step.action}
    >
      {body}
      {stepShown ? (
        <details className="ad__technical" data-permission-help="">
          <summary>{text.help}</summary>
          {step.action === "capture-check" ? null : (
            <p data-permission-note="administrator">{text.administrator}</p>
          )}
          <p>{text.missingRow}</p>
          <p data-permission-note="other-build">{text.otherBuild}</p>
        </details>
      ) : null}
    </div>
  );
}

// A state of the whole Agent Desktop, not of one Environment: one sentence, its details folded.
function Notice({
  kind,
  sentence,
  details,
  text,
}: {
  readonly kind: string;
  readonly sentence: string;
  readonly details?: string;
  readonly text: DeviceText;
}) {
  return (
    <div className="ad__notice" role="alert" data-device-problem={kind}>
      <p>{sentence}</p>
      {details === undefined ? null : (
        <details className="ad__technical">
          <summary>{text.technical}</summary>
          <p>{details}</p>
        </details>
      )}
    </div>
  );
}

export function AgentDesktopView({
  status,
  text,
  locale,
  actions,
}: {
  readonly status: DeviceStatus | null;
  readonly text: DeviceText;
  readonly locale: Locale;
  readonly actions: AgentDesktopActions;
}) {
  const [stopping, setStopping] = useState(false);
  const [stopFailed, setStopFailed] = useState(false);
  const [actionFailed, setActionFailed] = useState<"action" | "sign-out" | null>(null);
  const now = useMinuteClock();
  if (status === null || status.state === "absent") return null;
  const failed = () => setActionFailed("action");
  const run = (call: () => Promise<void>, failure: "action" | "sign-out" = "action") => {
    setActionFailed(null);
    call().catch(() => setActionFailed(failure));
  };
  const stopAgent = () => {
    setStopping(true);
    setStopFailed(false);
    actions
      .stop()
      .catch(() => setStopFailed(true))
      .finally(() => setStopping(false));
  };
  const agent = status.agent === null || status.agent === "unknown" ? null : status.agent;
  // Every waiting switch waits for the one sign-in, so its address shows under the first one only.
  const firstSigningIn = status.switches.find(
    (entry) => entry.switch.phase === "signing-in",
  )?.origin;
  const agentEntry =
    agent === null
      ? undefined
      : status.switches.find((entry) => entry.origin === agent.environmentId);
  const agentChannel = agentEntry?.channel;
  // The Environment's own name where the app read it, else the name from its address.
  const agentName =
    agent === null
      ? ""
      : agentEntry === undefined
        ? environmentName(agent.environmentId).name
        : namedEnvironment(agentEntry.origin, agentEntry).name;
  return (
    <section aria-label={text.title} className="ad" data-device-state={status.state}>
      <div className="ad__body">
        <header className="ad__head">
          <h1>{text.computer}</h1>
          <Help label={text.help}>{text.computerHelp}</Help>
        </header>
        <p className="ad__muted" data-device-lead>
          {text.computerLead}
        </p>
        {status.state === "starting" ? <p className="ad__muted">{text.starting}</p> : null}
        {status.state === "failed" ? (
          <Notice kind="failed" sentence={text.failed} text={text} />
        ) : null}
        {status.state === "lost" ? (
          status.agent === "unknown" ? (
            <Notice kind="lost" sentence={text.lost} details={text.lostDetail} text={text} />
          ) : (
            <Notice
              kind="lost-confirmed"
              sentence={text.lostConfirmed}
              details={text.lostConfirmedDetail}
              text={text}
            />
          )
        ) : null}
        {agent === null ? null : (
          <div className="ad__working" data-device-agent={agent.environmentId}>
            <span className="ad__dot" data-state="working" aria-hidden="true" />
            <span className="ad__working-text">
              <strong>
                {agentChannel?.state === "working" && agentChannel.application !== ""
                  ? text.workingIn.replace("{application}", agentChannel.application)
                  : text.workingTitle}
              </strong>
              <small>{agentName}</small>
            </span>
            <button
              type="button"
              className="ad__stop"
              data-action="device-stop"
              disabled={stopping}
              onClick={stopAgent}
            >
              {text.stop}
            </button>
          </div>
        )}
        {stopFailed ? (
          <p className="ad__error" role="alert" data-device-problem="stop-failed">
            {text.stopFailed}
          </p>
        ) : null}
        {status.permissions === undefined ? null : (
          <Permissions
            permissions={status.permissions}
            text={text.permissions}
            onAnswer={(answer) => run(() => actions.answerPermissionGuide(answer))}
            onOpen={(kind) => run(() => actions.openPermissionSettings(kind))}
            onAsk={() => run(() => actions.askScreenRecording())}
            onCheck={() => run(() => actions.checkScreenCapture())}
            onRestart={() => run(() => actions.restartApp())}
          />
        )}
        {status.switches.length === 0 ? (
          <div className="ad__empty" data-device-environments="none">
            <p className="ad__empty-title">{text.noEnvironments}</p>
            {status.addable === null ? (
              <p className="ad__empty-hint" data-device-add="none">
                {text.addHint}
              </p>
            ) : null}
          </div>
        ) : (
          <ul className="ad__envs">
            {status.switches.map((entry) => (
              <EnvironmentRow
                key={entry.origin}
                entry={entry}
                text={text}
                locale={locale}
                now={now}
                actions={actions}
                onFailure={failed}
                signInCopyable={status.signInCopyable === true && entry.origin === firstSigningIn}
              />
            ))}
          </ul>
        )}
        {status.addable === null ? null : (
          <div className="ad__add" data-device-add={status.addable}>
            <button
              type="button"
              className="ad__primary"
              data-action="device-add"
              onClick={() => run(() => actions.addEnvironment(status.addable ?? ""))}
            >
              {text.add}
            </button>
          </div>
        )}
        {actionFailed ? (
          <p className="ad__error" role="alert" data-device-problem="action-failed">
            {actionFailed === "sign-out" ? text.signOutFailed : text.actionFailed}
          </p>
        ) : null}
      </div>
      <footer className="ad__account" data-device-account={status.account}>
        <span>
          {status.account === "signed-out"
            ? text.signedOut
            : status.accountName === undefined
              ? text.signedIn
              : text.signedInAs.replace("{name}", status.accountName)}
        </span>
        {status.account === "signed-in" ? (
          <button
            type="button"
            className="ad__quiet"
            data-action="device-sign-out"
            onClick={() => run(() => actions.signOut(), "sign-out")}
          >
            {text.signOut}
          </button>
        ) : null}
      </footer>
    </section>
  );
}
