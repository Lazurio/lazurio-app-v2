import { assert, describe, it } from "@effect/vitest";

import { messages } from "./messages.ts";
import { indexed, movesTo, rowDetail, sectionTitle, shortcutKeys } from "./switcherRows.ts";

const words = messages.cs.switcher;

describe("the top bar's Environment switcher rows", () => {
  it("names the sections, an Organization without a name as such", () => {
    assert.strictEqual(sectionTitle({ _tag: "Recent" }, words), "Naposledy");
    assert.strictEqual(sectionTitle({ _tag: "Home" }, words), "Domů (vaše Prostředí)");
    assert.strictEqual(
      sectionTitle({ _tag: "Organization", name: "Ukázková Organizace" }, words),
      "Ukázková Organizace",
    );
    assert.strictEqual(sectionTitle({ _tag: "Organization", name: null }, words), "Bez Organizace");
  });

  it("says a row's Organization and its kind as people name it", () => {
    const row = { name: "Sklad", access: "own", current: false } as const;
    assert.strictEqual(
      rowDetail({ ...row, organization: "Ukázková Organizace", kind: "team" }, words),
      "Ukázková Organizace · Týmové Prostředí",
    );
    // One with automations is a Work Environment (decision 0207).
    assert.strictEqual(rowDetail({ ...row, kind: "automated" }, words), "Pracovní Prostředí");
    // One the person services is someone else's, in the 0248 frame's words, whatever its kind
    // (Matěj, 2026-12-11); the catalog's "services" kind alone has no name.
    assert.strictEqual(
      rowDetail({ ...row, organization: "Org", kind: "work", access: "service" }, words),
      "Org · Cizí Prostředí",
    );
    assert.strictEqual(
      rowDetail({ ...row, kind: "team", access: "service" }, words),
      "Cizí Prostředí",
    );
    assert.strictEqual(
      rowDetail({ ...row, kind: "work", access: "service" }, messages.en.switcher),
      "Someone else's Environment",
    );
    // The other way round: a "services" kind the person owns is not marked, as no red frame is.
    assert.strictEqual(rowDetail({ ...row, organization: "Org", kind: "services" }, words), "Org");
  });

  it("counts the cursor's rows across the sections, as the main process does", () => {
    const row = (name: string) => ({ name, kind: "work", access: "own", current: false }) as const;
    const counted = indexed([
      { title: { _tag: "Recent" }, rows: [row("a")] },
      { title: { _tag: "Home" }, rows: [row("b"), row("c")] },
    ]);
    assert.deepStrictEqual(
      counted.map((section) => section.rows.map((each) => [each.row.name, each.index])),
      [
        [["a", 0]],
        [
          ["b", 1],
          ["c", 2],
        ],
      ],
    );
  });

  it("moves the cursor one row at a time to the row chosen", () => {
    assert.deepStrictEqual(movesTo(0, 2), [1, 1]);
    assert.deepStrictEqual(movesTo(3, 1), [-1, -1]);
    assert.deepStrictEqual(movesTo(1, 1), []);
  });

  it("writes the shortcut as the system does", () => {
    assert.strictEqual(shortcutKeys(true), "⌘⇧E");
    assert.strictEqual(shortcutKeys(false), "Ctrl+Shift+E");
  });
});
