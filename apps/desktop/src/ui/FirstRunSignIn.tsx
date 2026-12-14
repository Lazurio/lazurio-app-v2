import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";

import type { AppStatus, LazurioBridge } from "../shared/bridge.ts";
import { followState } from "./followState.ts";
import { firstRunText } from "./firstRunText.ts";
import { messages, type Locale } from "./messages.ts";
import "./firstRun.css";

type Actions = Pick<
  LazurioBridge,
  "status" | "onStatus" | "signIn" | "signInElsewhere" | "copySignIn" | "finishSignInElsewhere"
>;

interface Props {
  readonly locale: Locale;
  readonly actions: Actions;
}

// A fresh test window is the only caller. Being signed out alone does not establish a first run.
export function FirstRunSignIn({
  locale,
  actions,
  children,
}: Props & { readonly children: ReactNode }) {
  const [status, setStatus] = useState<AppStatus>();
  useEffect(() => followState(actions.onStatus, actions.status, setStatus), [actions]);
  if (!status) return null;
  if (
    status.account !== "signed-out" ||
    status.networksProblem !== null ||
    (status.tailnetSource !== "built-in" && status.tailnetSource !== "lazurio-auth")
  ) {
    return children;
  }
  return <SignInCard locale={locale} actions={actions} status={status} />;
}

function SignInCard({ locale, status, actions }: Props & { readonly status: AppStatus }) {
  const text = firstRunText[locale];
  const [attempt, setAttempt] = useState<"browser" | "elsewhere" | null>(null);
  const [failed, setFailed] = useState(false);
  const busy = attempt !== null || status.signingIn === true;
  // A second activation can arrive before React commits the disabled buttons.
  const inFlight = useRef(false);
  const start = async (where: "browser" | "elsewhere") => {
    if (busy || inFlight.current) return;
    inFlight.current = true;
    setAttempt(where);
    setFailed(false);
    try {
      await (where === "browser" ? actions.signIn() : actions.signInElsewhere());
    } catch {
      setFailed(true);
    } finally {
      inFlight.current = false;
      setAttempt(null);
    }
  };
  return (
    <main className="first-run" data-first-run="" lang={locale}>
      <section aria-labelledby="first-run-title">
        <span className="first-run__step">
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <circle cx="7" cy="12" r="4" />
            <path d="M11 12h10v4m-4-4v3" />
          </svg>
          {text.step}
        </span>
        <h1 id="first-run-title">{text.title}</h1>
        <p>{text.lead}</p>
        <ol>
          {text.steps.map(([name, detail], index) => (
            <li key={name} aria-current={index === 0 ? "step" : undefined}>
              <span aria-hidden="true">{index + 1}</span>
              <div>
                <strong>{name}</strong>
                {detail}
              </div>
            </li>
          ))}
        </ol>
        <div className="first-run__actions">
          <button type="button" disabled={busy} onClick={() => void start("browser")}>
            {text.signIn}
          </button>
          <button type="button" disabled={busy} onClick={() => void start("elsewhere")}>
            {text.copy}
          </button>
        </div>
        {failed && !busy ? <p role="alert">{messages[locale].networksSignInFailed}</p> : null}
        {attempt === "elsewhere" ? (
          status.signInCopyable ? (
            <OtherBrowser locale={locale} actions={actions} />
          ) : (
            <p role="status">{text.copying}</p>
          )
        ) : busy ? (
          <p role="status">{text.waiting}</p>
        ) : null}
        <p>{text.note}</p>
      </section>
    </main>
  );
}

// The main process owns the short-lived link. Copy only once it is ready, without
// exposing it to the renderer or starting another sign-in when the clipboard fails.
function OtherBrowser({ locale, actions }: Props) {
  const text = firstRunText[locale];
  const common = messages[locale];
  const [copy, setCopy] = useState<"pending" | "copied" | "failed">("pending");
  const [address, setAddress] = useState("");
  const [finish, setFinish] = useState<"idle" | "pending" | "wrong">("idle");
  const field = useRef<HTMLInputElement>(null);
  const finishing = useRef(false);
  const errorId = useId();
  const started = useRef(false);
  const copyLink = useCallback(() => {
    field.current?.focus();
    setCopy("pending");
    void actions.copySignIn().then(
      () => setCopy("copied"),
      () => setCopy("failed"),
    );
  }, [actions]);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    copyLink();
  }, [copyLink]);
  useEffect(() => {
    if (finish === "wrong") field.current?.focus();
  }, [finish]);
  return (
    <>
      {copy === "failed" ? (
        <p role="alert">{text.copyFailed}</p>
      ) : (
        <p role="status">{copy === "copied" ? text.copied : text.copying}</p>
      )}
      <button type="button" onClick={copyLink} disabled={copy === "pending"}>
        {text.copyAgain}
      </button>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!address.trim() || finishing.current) return;
          // Claim the return before React disables the form. Success replaces the card.
          finishing.current = true;
          setFinish("pending");
          void actions.finishSignInElsewhere(address).catch(() => {
            finishing.current = false;
            setFinish("wrong");
          });
        }}
      >
        <label>
          {common.networksSignInElsewhereField}
          <input
            ref={field}
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={4096}
            value={address}
            disabled={finish === "pending"}
            aria-describedby={finish === "wrong" ? errorId : undefined}
            aria-invalid={finish === "wrong"}
            onChange={(event) => {
              setAddress(event.currentTarget.value);
              setFinish("idle");
            }}
          />
        </label>
        {finish === "wrong" ? (
          <p id={errorId} role="alert">
            {common.networksSignInElsewhereWrong}
          </p>
        ) : null}
        <button type="submit" disabled={!address.trim() || finish === "pending"}>
          {common.networksSignInElsewhereFinish}
        </button>
      </form>
    </>
  );
}
