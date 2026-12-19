import { useCallback, useReducer, useRef, useState } from "react";

import { Bubble } from "../Bubble.tsx";
import { previewMessages, type Locale } from "../messages.ts";

type Workspace = "atelier" | "studio";
type Page = "home" | "invoice" | "run";
interface Selection {
  readonly workspace: Workspace;
  readonly page: Page;
}
export const initial: Selection = { workspace: "atelier", page: "home" };
export const navigate = (state: Selection, action: Workspace | Page): Selection =>
  action === "atelier" || action === "studio"
    ? { workspace: action, page: "home" }
    : { ...state, page: action };

// The bubble lives in the document. It never needs a native resize command.
const inDocument = () => {};

export function Overview({ locale }: { readonly locale: Locale }) {
  const [language, setLanguage] = useState(locale);
  const [selection, select] = useReducer(navigate, initial);
  const [about, setAbout] = useState(false);
  const help = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const close = useCallback(() => {
    setAbout(false);
    help.current?.focus();
  }, []);
  const words = previewMessages[language];
  const { workspace, page } = selection;
  const studio = workspace === "studio";
  const invoice = studio ? "FV-204" : "FV-103";
  const price = new Intl.NumberFormat(language === "cs" ? "cs-CZ" : "en-GB", {
    style: "currency",
    currency: "CZK",
    maximumFractionDigits: 0,
  }).format(studio ? 4800 : 18600);
  const run = studio ? words.check : words.summary;
  const open = (next: Page) => {
    select(next);
    heading.current?.focus();
  };
  return (
    <div className="preview" lang={language}>
      <header className="preview-tools">
        <span className="unified-topbar__brand">Lazurio</span>
        <span className="preview-badge">{words.offline}</span>
        <button
          type="button"
          aria-label={words.language}
          onClick={() => setLanguage(language === "cs" ? "en" : "cs")}
        >
          {language === "cs" ? "EN" : "CS"}
        </button>
        <button
          ref={help}
          type="button"
          data-action="preview-help"
          aria-expanded={about}
          onClick={() => setAbout(!about)}
        >
          {words.about}
        </button>
        {about ? (
          <Bubble
            title={words.offline}
            closeLabel={words.close}
            room={undefined}
            place={{ end: true }}
            toggle="preview-help"
            name="preview"
            onBubble={inDocument}
            onClose={close}
          >
            <p>{words.limits}</p>
          </Bubble>
        ) : null}
      </header>
      <main>
        <nav aria-label={words.context}>
          {(["atelier", "studio"] as const).map((id) => (
            <button
              type="button"
              key={id}
              aria-pressed={workspace === id}
              onClick={() => select(id)}
            >
              <strong>{words[id]}</strong>
              <span>{id === "atelier" ? words.work : words.team}</span>
            </button>
          ))}
        </nav>
        <section aria-labelledby="preview-title">
          {page !== "home" ? (
            <button type="button" onClick={() => open("home")}>
              ← {words.back}
            </button>
          ) : null}
          <h1 id="preview-title" ref={heading} tabIndex={-1}>
            {page === "home" ? words.title : page === "invoice" ? words.invoice : words.run}
          </h1>
          <p className="preview-caption">
            {words[workspace]} · {words.sample}
          </p>
          {page === "home" ? (
            <div className="preview-grid">
              <button type="button" onClick={() => open("invoice")}>
                <span>{words.finance}</span>
                <strong>{price}</strong>
                <span>
                  {words.due} · {invoice}
                </span>
                <b>{words.open} →</b>
              </button>
              <button type="button" onClick={() => open("run")}>
                <span>{words.bots}</span>
                <strong>{run}</strong>
                <span>{words.result}</span>
                <b>{words.open} →</b>
              </button>
            </div>
          ) : page === "invoice" ? (
            <article>
              <h2>
                {words.finance} · {invoice}
              </h2>
              <dl>
                <dt>{words.supplier}</dt>
                <dd>{studio ? words.atelier : words.studio}</dd>
                <dt>{words.item}</dt>
                <dd>{studio ? words.paper : words.print}</dd>
                <dt>{words.amount}</dt>
                <dd>{price}</dd>
              </dl>
            </article>
          ) : (
            <article>
              <h2>
                {words.bots} · {run}
              </h2>
              <p>{studio ? words.supply : words.morning}</p>
            </article>
          )}
          <footer>{words.limits}</footer>
        </section>
      </main>
    </div>
  );
}
