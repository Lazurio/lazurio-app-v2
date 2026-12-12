import { useEffect, useRef, useState } from "react";

import type { ShellView } from "../shared/bridge.ts";

import { Bubble } from "./Bubble.tsx";
import type { Text } from "./messages.ts";
import { indexed, movesTo, rowDetail, sectionTitle, shortcutKeys } from "./switcherRows.ts";

// The unified window's Environment switcher (round 6, screen 06): the button with the right panel's
// and the 0248 frame's Environment, never Chat's (v2#48), and the dialog of Cmd/Ctrl+Shift+E under
// it. The main process holds the dialog's state (EnvironmentSwitcher.ts); the bar draws it and asks
// for each step over the shell's bridge (ShellBridge.ts).

type Switcher = NonNullable<ShellView["switcher"]>;

const MAC = navigator.userAgent.includes("Mac");
const command = (asked: Parameters<typeof window.lazurio.shell.command>[0]) =>
  window.lazurio.shell.command(asked);

export function EnvironmentSwitch({
  text,
  switcher,
  frame,
  room,
  onBubble,
}: {
  readonly text: Text;
  readonly switcher: Switcher;
  readonly frame: ShellView["frame"];
  readonly room: number | undefined;
  // The bar's report of its bubble's height (Bubble.tsx).
  readonly onBubble: (height: number) => void;
}) {
  const words = text.switcher;
  const button = useRef<HTMLButtonElement>(null);
  const [left, setLeft] = useState(8);
  const open = switcher.open;
  useEffect(() => {
    if (open) setLeft(button.current?.getBoundingClientRect().left ?? 8);
  }, [open]);
  const current = switcher.current;
  // As the prototype's button says it: the Environment and its Organization.
  const name =
    current === null
      ? (frame?.environment ?? words.none)
      : [current.name, current.organization].filter((part) => part !== undefined).join(" · ");
  // A narrow bar has no room for the frame's label (UnifiedTopBar.tsx): the button says it too.
  const tag =
    frame === null ? undefined : frame.tone === "red" ? text.frame.serviced : text.frame.shared;
  return (
    <>
      <button
        ref={button}
        type="button"
        className="unified-switch"
        data-action="environment-switcher"
        data-tone={frame?.tone ?? "own"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${words.open}: ${tag === undefined ? name : `${tag} · ${name}`}`}
        onClick={() => void command({ _tag: "SwitcherToggle" })}
      >
        <span className="unified-switch__dot" aria-hidden="true" />
        <span className="unified-switch__name">{name}</span>
        <kbd className="unified-switch__keys" aria-hidden="true">
          {shortcutKeys(MAC)}
        </kbd>
        <svg
          className="unified-switch__chevron"
          width={12}
          height={12}
          viewBox="0 0 16 16"
          aria-hidden="true"
          focusable="false"
        >
          <path
            d="M4 6l4 4 4-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      {open ? (
        <Bubble
          title={words.title}
          closeLabel={words.close}
          room={room}
          place={{ left }}
          toggle="environment-switcher"
          name="switcher"
          width={360}
          onBubble={onBubble}
          onClose={() => void command({ _tag: "SwitcherClose" })}
        >
          <SwitcherDialog text={text} switcher={switcher} />
        </Bubble>
      ) : null}
    </>
  );
}

function SwitcherDialog({ text, switcher }: { readonly text: Text; readonly switcher: Switcher }) {
  const words = text.switcher;
  // The search as typed: the main process's copy follows it one round trip later.
  const [query, setQuery] = useState(switcher.query);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const sections = indexed(switcher.sections);
  const rows = sections.flatMap((section) => section.rows);
  // After Bubble's own focus: the search takes the keys, also once the bar's view gets the focus.
  useEffect(() => {
    const focus = () => search.current?.focus();
    focus();
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, []);
  useEffect(() => {
    list.current
      ?.querySelector(`[data-switcher-index="${switcher.cursor}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [switcher.cursor]);
  const choose = async (index: number) => {
    for (const by of movesTo(switcher.cursor, index)) {
      await command({ _tag: "SwitcherMove", by });
    }
    await command({ _tag: "SwitcherChoose" });
  };
  const optionId = (index: number) => `environment-switcher-${index}`;
  return (
    <div className="switcher">
      <p className="switcher__scope">{words.scope}</p>
      <div className="switcher__shortcut">
        {words.shortcut.replace("{keys}", shortcutKeys(MAC))}
      </div>
      <input
        ref={search}
        className="switcher__search"
        type="search"
        role="combobox"
        aria-label={words.search}
        aria-expanded={true}
        aria-controls="environment-switcher-list"
        aria-activedescendant={rows.length === 0 ? undefined : optionId(switcher.cursor)}
        placeholder={words.search}
        spellCheck={false}
        autoComplete="off"
        // As long as the main process takes a search (ShellBridge.ts), so the rows follow it.
        maxLength={200}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          void command({ _tag: "SwitcherType", query: event.target.value });
        }}
        onKeyDown={(event) => {
          // An input method's own Enter and arrows pick its candidate, not an Environment.
          if (event.nativeEvent.isComposing) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            void command({ _tag: "SwitcherMove", by: event.key === "ArrowDown" ? 1 : -1 });
          } else if (event.key === "Enter") {
            event.preventDefault();
            void command({ _tag: "SwitcherChoose" });
          }
        }}
      />
      <div
        ref={list}
        id="environment-switcher-list"
        className="switcher__list"
        role="listbox"
        aria-label={words.title}
      >
        {rows.length === 0 ? <p className="switcher__empty">{words.empty}</p> : null}
        {sections.map((section) => (
          <div
            key={`${section.title._tag}:${section.title._tag === "Organization" ? section.title.name : ""}`}
            className="switcher__section"
            role="group"
            aria-label={sectionTitle(section.title, words)}
          >
            <div className="switcher__title" aria-hidden="true">
              {sectionTitle(section.title, words)}
            </div>
            {section.rows.map(({ row, index }) => {
              const detail = rowDetail(row, words);
              return (
                <div
                  key={index}
                  id={optionId(index)}
                  className="switcher__row"
                  role="option"
                  aria-selected={index === switcher.cursor}
                  aria-current={row.current ? "true" : undefined}
                  data-switcher-index={index}
                  data-cursor={index === switcher.cursor}
                  // Keeps the focus in the search, which takes the keys.
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => void choose(index)}
                >
                  <span className="switcher__row-text">
                    <span className="switcher__row-name">{row.name}</span>
                    {detail === "" ? null : <span className="switcher__row-detail">{detail}</span>}
                  </span>
                  {row.current ? (
                    <svg
                      className="switcher__check"
                      width={14}
                      height={14}
                      viewBox="0 0 16 16"
                      role="img"
                      aria-label={words.current}
                    >
                      <path
                        d="M3.5 8.5l3 3 6-7"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  ) : null}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
