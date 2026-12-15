import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { indexed, movesTo } from "../ui/switcherRows.ts";

import * as Switcher from "./EnvironmentSwitcher.ts";

const environment = (
  environmentId: string,
  name: string,
  kind: Switcher.SwitcherEnvironment["kind"],
  access: Switcher.SwitcherEnvironment["access"],
  organization?: string,
): Switcher.SwitcherEnvironment =>
  organization === undefined
    ? { environmentId, name, kind, access }
    : { environmentId, name, kind, access, organization };

const MINE = environment("a", "Moje Osobní", "personal", "own");
const WORK = environment("b", "Pracovní Prostředí", "work", "own", "Beta");
const TEAM = environment("c", "Týmové Prostředí", "team", "own", "Beta");
const HENRY = environment("d", "Henry", "automated", "own", "Beta");
const SERVICED = environment("e", "Prostředí kolegy", "work", "service", "Beta");
const UNKNOWN = environment("f", "Neznámé", "work", "unknown", "Alfa");
const LOOSE = environment("g", "Bez Organizace", "team", "service");
const ALL = [SERVICED, LOOSE, UNKNOWN, HENRY, TEAM, WORK, MINE];

const open = (state: Switcher.SwitcherState = Switcher.initial) => Switcher.toggled(state);
const titles = (sections: ReadonlyArray<Switcher.Section>) =>
  sections.map((section) =>
    section.title._tag === "Organization"
      ? Option.getOrElse(section.title.name, () => "—")
      : section.title._tag,
  );
const ids = (section: Switcher.Section | undefined) =>
  (section?.environments ?? []).map((each) => each.environmentId);

describe("the Environment switcher's model", () => {
  it("lists Domů first, the person's own Personal, Work and Team, then each Organization's", () => {
    const sections = Switcher.sectionsOf(ALL, open());
    assert.deepStrictEqual(titles(sections), ["Home", "Alfa", "Beta", "—"]);
    assert.deepStrictEqual(ids(sections[0]), ["a", "b", "c"]);
    // An Environment whose access Auth does not say is never Domů.
    assert.deepStrictEqual(ids(sections[1]), ["f"]);
    // The person's own Henry is the Organization's, with someone else's they service.
    assert.deepStrictEqual(ids(sections[2]), ["e", "d"]);
    assert.deepStrictEqual(ids(sections[3]), ["g"]);
  });

  it("puts up to three recent ones first, never the current one, and none while searching", () => {
    const state: Switcher.SwitcherState = {
      ...Switcher.initial,
      current: Option.some("e"),
      recent: ["e", "d", "c", "b", "a"],
    };
    const sections = Switcher.sectionsOf(ALL, open(state));
    assert.strictEqual(sections[0]?.title._tag, "Recent");
    assert.deepStrictEqual(ids(sections[0]), ["d", "c", "b"]);
    const searching = Switcher.typed(open(state), "Henry");
    assert.deepStrictEqual(titles(Switcher.sectionsOf(ALL, searching)), ["Beta"]);
  });

  it.each([
    { query: "prostredi", found: ["b", "c", "e"] },
    { query: "  BETA ", found: ["b", "c", "e", "d"] },
    { query: "nic takového", found: [] },
  ])("finds '$query' by name and Organization, without case or diacritics", ({ query, found }) => {
    const state = Switcher.typed(open(), query);
    assert.deepStrictEqual(
      Switcher.rowsOf(ALL, state).map((each) => each.environmentId),
      found,
    );
  });

  it("opens with an empty search, and the shortcut again closes it", () => {
    const opened = Switcher.typed(open(), "x");
    assert.deepStrictEqual(Switcher.toggled(opened).dialog, { _tag: "Closed" });
    assert.deepStrictEqual(open(Switcher.toggled(opened)).dialog, {
      _tag: "Open",
      query: "",
      cursor: 0,
    });
    assert.deepStrictEqual(Switcher.closed(opened).dialog, { _tag: "Closed" });
    // A closed dialog takes no typing.
    assert.strictEqual(Switcher.typed(Switcher.initial, "x"), Switcher.initial);
  });

  it("starts the cursor on the first match again when the search changes", () => {
    let state = open();
    for (let step = 0; step < 4; step += 1) state = Switcher.moved(ALL, state, 1);
    state = Switcher.typed(state, "prostredi");
    assert.deepStrictEqual(state.dialog, { _tag: "Open", query: "prostredi", cursor: 0 });
    assert.deepStrictEqual(Switcher.chosen(ALL, state).environmentId, Option.some("b"));
  });

  it("moves the cursor down and up, and stops at the ends", () => {
    let state = open();
    state = Switcher.moved(ALL, state, -1);
    assert.deepStrictEqual(state.dialog, { _tag: "Open", query: "", cursor: 0 });
    for (let step = 0; step < 10; step += 1) state = Switcher.moved(ALL, state, 1);
    assert.deepStrictEqual(state.dialog, { _tag: "Open", query: "", cursor: ALL.length - 1 });
  });

  it("chooses the row under the cursor: current, the latest recent one, and the dialog closes", () => {
    const state = Switcher.moved(ALL, open({ ...Switcher.initial, recent: ["e", "b"] }), 1);
    // Recent: e, b; then Domů: a, b, c. The cursor is on b.
    const choice = Switcher.chosen(ALL, state);
    assert.deepStrictEqual(choice.environmentId, Option.some("b"));
    assert.deepStrictEqual(choice.state, {
      current: Option.some("b"),
      recent: ["b", "e"],
      dialog: { _tag: "Closed" },
    });
  });

  it("keeps five recent ones at most", () => {
    let state = Switcher.initial;
    for (const id of ["a", "b", "c", "d", "e", "f"]) {
      const target = Switcher.typed(
        open(state),
        ALL.find((each) => each.environmentId === id)?.name ?? "",
      );
      state = Switcher.chosen(ALL, target).state;
    }
    assert.deepStrictEqual(state.recent, ["f", "e", "d", "c", "b"]);
  });

  it("chooses nothing where no row is, or while the dialog is closed", () => {
    const none = Switcher.typed(open(), "nic takového");
    assert.deepStrictEqual(Switcher.chosen(ALL, none), {
      state: none,
      environmentId: Option.none(),
    });
    assert.deepStrictEqual(Switcher.chosen(ALL, Switcher.initial).environmentId, Option.none());
  });

  it("forgets an Environment that left the catalog, and keeps the cursor on a row", () => {
    let state: Switcher.SwitcherState = {
      current: Option.some("e"),
      recent: ["e", "a"],
      dialog: { _tag: "Open", query: "", cursor: 6 },
    };
    state = Switcher.withCatalog([MINE, WORK], state);
    assert.deepStrictEqual(state, {
      current: Option.none(),
      recent: ["a"],
      // Recent: a; Domů: a, b.
      dialog: { _tag: "Open", query: "", cursor: 2 },
    });
  });

  it("gives the top bar names, kinds and the cursor, never an Environment's id", () => {
    const state: Switcher.SwitcherState = {
      current: Option.some("b"),
      recent: [],
      dialog: { _tag: "Open", query: "", cursor: 1 },
    };
    const view = Switcher.switcherViewOf(ALL, state);
    assert.strictEqual(view.open, true);
    assert.strictEqual(view.cursor, 1);
    assert.deepStrictEqual(view.current, { name: "Pracovní Prostředí", organization: "Beta" });
    assert.deepStrictEqual(view.sections[0]?.title, { _tag: "Home" });
    assert.deepStrictEqual(view.sections[0]?.rows[1], {
      name: "Pracovní Prostředí",
      organization: "Beta",
      kind: "work",
      access: "own",
      current: true,
    });
    const said = JSON.stringify(view);
    for (const environment of ALL) assert.notInclude(said, `"${environment.environmentId}"`);
  });

  it("names the right panel's Environment before any choice: the catalog's first", () => {
    const view = Switcher.switcherViewOf(ALL, Switcher.initial);
    assert.strictEqual(view.current?.name, SERVICED.name);
    const marked = view.sections.flatMap((section) => section.rows.filter((row) => row.current));
    assert.deepStrictEqual(
      marked.map((row) => row.name),
      [SERVICED.name],
    );
    assert.strictEqual(Switcher.switcherViewOf([], Switcher.initial).current, null);
  });

  it("marks only an Environment the person services, by its access, whatever its kind", () => {
    const rows = Switcher.switcherViewOf(ALL, Switcher.initial).sections.flatMap(
      (section) => section.rows,
    );
    const serviced = rows.filter((row) => row.access === "service").map((row) => row.name);
    // A serviced Team Environment is someone else's first, as the red frame around it.
    assert.deepStrictEqual(serviced.toSorted(), [LOOSE.name, SERVICED.name].toSorted());
    assert.strictEqual(rows.find((row) => row.name === TEAM.name)?.access, "own");
    // The other way round: an own Environment of the catalog's "services" kind is not serviced.
    const ownServices = environment("h", "Vlastní služby", "services", "own", "Beta");
    const withOwnServices = Switcher.switcherViewOf([...ALL, ownServices], Switcher.initial);
    const ownRow = withOwnServices.sections
      .flatMap((section) => section.rows)
      .find((row) => row.name === ownServices.name);
    assert.strictEqual(ownRow?.access, "own");
  });

  it.effect("types, moves and chooses through the store, and tells each change", () =>
    Effect.gen(function* () {
      const switcher = yield* Switcher.make(() => ALL);
      let changes = 0;
      const stop = switcher.onChange(() => {
        changes += 1;
      });
      yield* switcher.toggle;
      yield* switcher.type("prostredi");
      yield* switcher.move(1);
      assert.deepStrictEqual(yield* switcher.choose, Option.some("c"));
      assert.deepStrictEqual((yield* switcher.state).dialog, { _tag: "Closed" });
      yield* switcher.toggle;
      yield* switcher.close;
      assert.strictEqual(changes, 6);
      stop();
      yield* switcher.toggle;
      assert.strictEqual(changes, 6);
    }),
  );

  it.effect("opens and closes over the catalog as it is at each step", () =>
    Effect.gen(function* () {
      let catalog: ReadonlyArray<Switcher.SwitcherEnvironment> = [MINE];
      const switcher = yield* Switcher.make(() => catalog);
      assert.strictEqual(yield* switcher.toggle, "Open");
      catalog = [];
      assert.deepStrictEqual((yield* switcher.state).dialog, {
        _tag: "Open",
        query: "",
        cursor: 0,
      });
      assert.strictEqual(yield* switcher.toggle, "Closed");
    }),
  );
});

it.effect(
  "forgets the selection, recent entries and query even when the next account has the same id",
  () =>
    Effect.gen(function* () {
      let rows = [MINE];
      const switcher = yield* Switcher.make(() => rows);
      yield* switcher.toggle;
      yield* switcher.choose;
      yield* switcher.toggle;
      yield* switcher.type("private");
      rows = [];
      yield* switcher.reset;
      rows = [MINE];
      assert.deepStrictEqual(yield* switcher.state, Switcher.initial);
    }),
);

describe("confirming the row targeted by the last switcher gesture", () => {
  const demo = (letters: string) =>
    [...letters].map((id) => environment(id, id, "work", "own", "Demo"));

  it.effect.each([
    { target: "B", before: 0, after: "ACD" },
    { target: "C", before: 1, after: "ABD" },
    { target: "C", before: 2, after: "ABD" },
    { target: "D", before: 0, after: "0ABCD" },
  ])(
    "rejects a click on $target when the rows change after $before moves",
    ({ target, before, after }) =>
      Effect.gen(function* () {
        let rows = demo("ABCD");
        const switcher = yield* Switcher.make(() => rows);
        yield* switcher.toggle;
        const view = yield* switcher.view;
        const clicked = indexed(view.sections)
          .flatMap((section) => section.rows)
          .find(({ row }) => row.name === target);
        if (!clicked) return assert.fail("missing original row");
        const moves = movesTo(view.cursor, clicked.index);
        for (const [step, by] of moves.entries()) {
          if (step === before) rows = demo(after);
          yield* switcher.move(by);
        }
        if (before === moves.length) rows = demo(after);
        const choice = yield* switcher.choose;
        assert.deepStrictEqual(
          [choice, yield* switcher.panelEnvironment],
          [Option.none(), Option.none()],
        );
        assert.deepStrictEqual((yield* switcher.state).recent, []);
        assert.isTrue(Option.isNone(yield* switcher.choose));
        yield* switcher.close;
        yield* switcher.toggle;
        const fresh = yield* switcher.view;
        for (const by of movesTo(fresh.cursor, 1)) yield* switcher.move(by);
        assert.deepStrictEqual(yield* switcher.choose, Option.some(after[1]));
      }),
  );

  it.effect("keeps a changed click invalid even when the original rows return before Enter", () =>
    Effect.gen(function* () {
      let rows = demo("ABCD");
      const switcher = yield* Switcher.make(() => rows);
      yield* switcher.toggle;
      const view = yield* switcher.view;
      rows = demo("ACD");
      for (const by of movesTo(view.cursor, 2)) {
        yield* switcher.move(by);
        rows = demo("ABCD");
      }
      assert.isTrue(Option.isNone(yield* switcher.choose));
      assert.isTrue(Option.isNone(yield* switcher.panelEnvironment));
    }),
  );

  it.effect("a refresh with the same labels and a different ID invalidates a click", () =>
    Effect.gen(function* () {
      let rows = demo("ABCD");
      const switcher = yield* Switcher.make(() => rows);
      yield* switcher.toggle;
      const view = yield* switcher.view;
      rows = demo("ABCD");
      rows[1] = environment("other", "B", "work", "own", "Demo");
      assert.deepStrictEqual(yield* switcher.view, view);
      rows = demo("ABCD");
      for (const by of movesTo(view.cursor, 1)) yield* switcher.move(by);
      assert.isTrue(Option.isNone(yield* switcher.choose));
      assert.isTrue(Option.isNone(yield* switcher.panelEnvironment));
    }),
  );

  it.effect("accepts a click across equivalent reads and ignores Enter on a closed dialog", () =>
    Effect.gen(function* () {
      let rows = demo("ABCD");
      let changes = 0;
      const switcher = yield* Switcher.make(
        () => rows,
        () => {
          changes += 1;
        },
      );
      yield* switcher.toggle;
      const view = yield* switcher.view;
      for (const by of movesTo(view.cursor, 2)) {
        rows = demo("DCBA"); // Same displayed order after sorting.
        yield* switcher.move(by);
      }
      assert.deepStrictEqual(yield* switcher.choose, Option.some("C"));
      assert.isTrue(Option.isNone(yield* switcher.choose));
      assert.deepStrictEqual(yield* switcher.panelEnvironment, Option.some("C"));
      assert.strictEqual(changes, 1);
      rows = demo("ABD");
      assert.isTrue(Option.isNone(yield* switcher.choose));
      assert.isTrue(Option.isNone(yield* switcher.panelEnvironment));
    }),
  );

  it.effect.each([
    { change: "remove B", moves: 1, after: "AC", target: "B" },
    { change: "remove the last row", moves: 2, after: "AB", target: "C" },
    { change: "insert before B", moves: 1, after: "0ABC", target: "B" },
  ])("rejects a stale Enter after $change", ({ moves, after, target }) =>
    Effect.gen(function* () {
      let rows = demo("ABC");
      const switcher = yield* Switcher.make(() => rows);
      yield* switcher.toggle;
      for (let i = 0; i < moves; i++) yield* switcher.move(1);
      const view = yield* switcher.view;
      assert.strictEqual(
        view.sections.flatMap((section) => section.rows)[view.cursor]?.name,
        target,
      );
      rows = demo(after);
      const choice = yield* switcher.choose;
      const panel = yield* switcher.panelEnvironment;
      assert.deepStrictEqual([choice, panel], [Option.none(), Option.none()]);
      assert.deepStrictEqual((yield* switcher.state).recent, []);
      // A repeated Enter or a late move and confirmation cannot revive this gesture.
      assert.isFalse((yield* switcher.view).open);
      assert.isTrue(Option.isNone(yield* switcher.choose));
      yield* switcher.move(-1);
      assert.isTrue(Option.isNone(yield* switcher.choose));
      yield* switcher.toggle;
      yield* switcher.move(1);
      const fresh = yield* switcher.view;
      const name = fresh.sections.flatMap((section) => section.rows)[fresh.cursor]?.name;
      assert.deepStrictEqual(yield* switcher.choose, Option.some(name));
      assert.deepStrictEqual(yield* switcher.panelEnvironment, Option.some(name));
    }),
  );

  it.effect("closes on a stale highlighted click and accepts a fresh click after reopening", () =>
    Effect.gen(function* () {
      const rows = demo("AB");
      const b = environment("B", "B", "work", "own", "Demo");
      rows[1] = { ...b, targetKey: Symbol() };
      const switcher = yield* Switcher.make(() => rows);
      yield* switcher.toggle;
      yield* switcher.move(1);
      const before = yield* switcher.view;
      rows[1] = { ...b, targetKey: Symbol() };
      assert.deepStrictEqual(yield* switcher.view, before);
      assert.deepStrictEqual(movesTo(before.cursor, 1), []);
      assert.isTrue(Option.isNone(yield* switcher.choose));
      assert.isFalse((yield* switcher.view).open);
      assert.isTrue(Option.isNone(yield* switcher.choose));
      yield* switcher.toggle;
      yield* switcher.move(1);
      assert.deepStrictEqual(movesTo((yield* switcher.view).cursor, 1), []);
      assert.deepStrictEqual(yield* switcher.choose, Option.some("B"));
      assert.isTrue(Option.isNone(yield* switcher.choose));
    }),
  );

  it.effect("accepts the same row after an equivalent catalog read", () =>
    Effect.gen(function* () {
      let rows = demo("ABC");
      const switcher = yield* Switcher.make(() => rows);
      yield* switcher.toggle;
      yield* switcher.move(1);
      rows = demo("ABC");
      assert.deepStrictEqual(yield* switcher.choose, Option.some("B"));
      assert.deepStrictEqual(yield* switcher.panelEnvironment, Option.some("B"));
    }),
  );
});
