import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { indexed, movesTo } from "../ui/switcherRows.ts";

import { make, panelPage } from "./ChatCatalogSession.ts";
import * as EnvironmentSwitcher from "./EnvironmentSwitcher.ts";
import { makePanelOpenings } from "./PanelRequests.ts";

const work = {
  id: "00000000-0000-4000-8000-000000000001",
  baseHost: "a.one.lazurio.io",
  kind: "work",
  apps: ["launchpad", "t3code"],
  state: "active",
};
const next = {
  ...work,
  id: "00000000-0000-4000-8000-000000000002",
  baseHost: "b.one.lazurio.io",
};
const third = {
  ...work,
  id: "00000000-0000-4000-8000-000000000003",
  baseHost: "c.one.lazurio.io",
};
const fourth = {
  ...work,
  id: "00000000-0000-4000-8000-000000000004",
  baseHost: "d.one.lazurio.io",
};
const origin = "https://launchpad.a.one.lazurio.io";

describe("the Chat catalog of one sign-in", () => {
  it.effect.each([
    { first: "A", second: "B", target: next },
    { first: "B", second: "A", target: next },
    { first: "A", second: "B", target: { ...work, baseHost: next.baseHost } },
    { first: "B", second: "A", target: { ...work, baseHost: next.baseHost } },
    { first: "A", second: "B", target: { ...work, id: next.id } },
    { first: "B", second: "A", target: { ...work, id: next.id } },
    { first: "A", second: "B", target: work },
    { first: "B", second: "A", target: work },
  ])(
    "rejects late records and names across $first to $second at $target.id on $target.baseHost",
    ({ first, second, target }) =>
      Effect.gen(function* () {
        let id = Option.some(first);
        const session = yield* make(Effect.sync(() => id));
        yield* session.read(Effect.succeed([work]));
        const began = Promise.withResolvers<void>();
        const held = Promise.withResolvers<Response>();
        const names = yield* Effect.forkChild(
          session.readNames(origin, () => {
            began.resolve();
            return held.promise;
          }),
        );
        yield* Effect.promise(() => began.promise);
        const asked = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<ReadonlyArray<unknown>>();
        const old = yield* Effect.forkChild(
          session.read(
            Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(answer))),
          ),
        );
        yield* Deferred.await(asked);
        id = Option.none();
        assert.isTrue(yield* session.sync);
        assert.isFalse(yield* session.read(Effect.succeed([work])));
        assert.deepStrictEqual(session.listAvailable(), []);
        assert.isTrue(Option.isNone(session.resolveTarget(work.id)));
        id = Option.some(second);
        yield* session.sync;
        assert.deepStrictEqual(session.listAvailable(), []);
        assert.strictEqual(
          yield* Effect.flip(session.read(Effect.fail("unavailable"))),
          "unavailable",
        );
        assert.deepStrictEqual(session.listAvailable(), []);
        assert.isTrue(yield* session.read(Effect.succeed([])));
        assert.deepStrictEqual(session.listAvailable(), []);
        yield* session.read(Effect.succeed([target]));
        assert.strictEqual(
          Option.getOrThrow(session.resolveTarget(target.id)).chatOrigin,
          `https://t3code.${target.baseHost}`,
        );
        const before = session.listAvailable();
        assert.deepStrictEqual(
          before.map((row) => row.environmentId),
          [target.id],
        );
        held.resolve(
          Response.json({
            schema: "lazurio.shell.v1",
            current: work.id,
            environments: [{ id: work.id, name: "Previous" }],
          }),
        );
        assert.isFalse(yield* Fiber.join(names));
        yield* Deferred.succeed(answer, []);
        assert.isFalse(yield* Fiber.join(old));
        assert.deepStrictEqual(session.listAvailable(), before);
        const freshOrigin = Option.getOrThrow(session.current().launchpadOf(target.id));
        assert.isTrue(
          yield* session.readNames(freshOrigin, () =>
            Promise.resolve(
              Response.json({
                schema: "lazurio.shell.v1",
                current: target.id,
                environments: [{ id: target.id, name: "Current" }],
              }),
            ),
          ),
        );
        assert.strictEqual(session.listAvailable()[0]?.name, "Current");
      }),
  );

  it.effect("accepts only the last read and checks Auth again even before its change event", () =>
    Effect.gen(function* () {
      let id = Option.some("A");
      const session = yield* make(Effect.sync(() => id));
      for (const change of [false, true]) {
        const asked = yield* Deferred.make<void>();
        const held = yield* Deferred.make<ReadonlyArray<unknown>>();
        const old = yield* Effect.forkChild(
          session.read(
            Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(held))),
          ),
        );
        yield* Deferred.await(asked);
        if (change) id = Option.some("B");
        else yield* session.read(Effect.succeed([next]));
        yield* Deferred.succeed(held, [work]);
        assert.isFalse(yield* Fiber.join(old));
        assert.isTrue(Option.isNone(session.resolveTarget(work.id)));
      }
    }),
  );
});

// Hold the answer after sessionFor and the catalog check, just before PanelRequests settles it.
const panelTest = Effect.gen(function* () {
  let shown: string | undefined;
  const pages: Array<string> = [];
  const routes: Array<{ environmentId: string; access: string }> = [];
  const answers: Array<ReturnType<typeof Promise.withResolvers<Option.Option<string>>>> = [];
  const openings = makePanelOpenings<string>({
    shown: () => shown !== undefined,
    starting: () => undefined,
    page: () => {
      const answer = Promise.withResolvers<Option.Option<string>>();
      answers.push(answer);
      return answer.promise;
    },
    show: (address) => {
      shown = address;
      pages.push(address);
    },
    close: () => {
      shown = undefined;
    },
    failed: () => assert.fail("unexpected page failure"),
  });
  const catalog = yield* make(Effect.succeedSome("A"), [work, next], openings.clear);
  const switcher = yield* EnvironmentSwitcher.make(
    catalog.switcherEnvironments,
    openings.environmentChanged,
  );
  const choose = (query: string) =>
    Effect.gen(function* () {
      yield* switcher.toggle;
      yield* switcher.type(query);
      return yield* switcher.choose;
    });
  const page = (wait = Effect.void) =>
    panelPage(
      catalog,
      Option.some(switcher),
      Option.some({
        sessionFor: (target) => {
          routes.push(target);
          return Effect.as(wait, {} as Electron.Session);
        },
        clearAll: Effect.void,
      }),
    ).pipe(Effect.map(Option.map((result) => result.address)));
  const prepareWith = (wait = Effect.void) =>
    Effect.gen(function* () {
      const answer = answers.shift();
      if (!answer) return assert.fail("expected a page request");
      const result = yield* page(wait);
      return Effect.promise(async () => {
        answer.resolve(result);
        await answer.promise;
      });
    });
  return {
    catalog,
    switcher,
    choose,
    openings,
    page,
    prepare: prepareWith(),
    prepareWith,
    routes,
    shown: () => shown,
    pages,
    answers,
  };
});

describe("the panel follows its advertised target across catalog reads", () => {
  for (const selection of ["implicit", "explicit"]) {
    for (const phase of ["shown", "pending"]) {
      it.effect.each([
        { reason: "Apps withdrawn", rows: [{ ...work, apps: ["t3code"] }, next] },
        {
          reason: "origin replaced",
          rows: [{ ...work, baseHost: "new.example.lazurio.io" }, next],
        },
        { reason: "access changed", rows: [{ ...work, access: "service" }, next] },
        { reason: "id removed", rows: [{ ...next, baseHost: work.baseHost }] },
        { reason: "no rights", rows: [] },
      ])(
        `drops the ${phase} ${selection} page without replacement on $reason`,
        ({ rows, reason }) =>
          Effect.gen(function* () {
            const panel = yield* panelTest;
            if (selection === "explicit") yield* panel.choose("A");
            panel.openings.toggle();
            const answer = yield* panel.prepare;
            if (phase === "shown") {
              yield* answer;
              assert.strictEqual(panel.shown(), origin + "/");
            }
            yield* panel.catalog.read(Effect.succeed(rows));
            assert.isUndefined(panel.shown());
            if (reason === "Apps withdrawn") {
              assert.isTrue(Option.isSome(panel.catalog.resolveTarget(work.id)));
            }
            if (reason === "id removed") {
              assert.isNull((yield* panel.switcher.view).current);
              assert.isTrue(Option.isNone(yield* panel.page()));
            }
            yield* panel.catalog.read(Effect.succeed([next, work]));
            if (phase === "pending") yield* answer;
            assert.isUndefined(panel.shown());
            assert.deepStrictEqual(panel.pages, phase === "shown" ? [origin + "/"] : []);
            assert.strictEqual(panel.answers.length, 0);
          }),
      );
    }
  }

  it.effect.each([false, true])("reorders during routing, temporarily revoked: %s", (revoked) =>
    Effect.gen(function* () {
      const panel = yield* panelTest;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const pending = yield* Effect.forkChild(
        panel.page(
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ),
      );
      yield* Deferred.await(started);
      if (revoked) yield* panel.catalog.read(Effect.succeed([{ ...work, apps: ["t3code"] }]));
      yield* panel.catalog.read(Effect.succeed([next, work]));
      yield* Deferred.succeed(release, undefined);
      assert.deepStrictEqual(
        yield* Fiber.join(pending),
        revoked ? Option.none() : Option.some(origin + "/"),
      );
      assert.strictEqual((yield* panel.switcher.view).current?.name, "A");
      panel.openings.toggle();
      yield* Effect.flatten(panel.prepare);
      yield* panel.catalog.read(Effect.succeed([work, next]));
      assert.strictEqual(panel.shown(), origin + "/");
      assert.strictEqual(panel.pages.length, 1);
      assert.strictEqual(panel.answers.length, 0);
    }),
  );

  it.effect("losing Apps on unconfirmed D keeps A until a fresh Chat-only choice", () =>
    Effect.gen(function* () {
      const panel = yield* panelTest;
      yield* panel.catalog.read(Effect.succeed([work, fourth]));
      panel.openings.toggle();
      yield* Effect.flatten(panel.prepare);
      yield* panel.switcher.toggle;
      yield* panel.switcher.type("D");
      yield* panel.catalog.read(Effect.succeed([work, { ...fourth, apps: ["t3code"] }]));
      assert.isTrue(Option.isNone(yield* panel.switcher.choose));
      assert.strictEqual(panel.shown(), origin + "/");
      assert.strictEqual(panel.answers.length, 0);
      assert.isTrue(Option.isSome(panel.catalog.resolveTarget(fourth.id)));
      assert.isFalse((yield* panel.switcher.view).open);
      assert.deepStrictEqual(yield* panel.choose("D"), Option.some(fourth.id));
      yield* Effect.flatten(panel.prepare);
      assert.isUndefined(panel.shown());
      assert.deepStrictEqual(panel.routes, [{ environmentId: work.id, access: "own" }]);
    }),
  );

  const chatOnly = { ...fourth, apps: ["t3code"] };
  const movedChat = { ...chatOnly, baseHost: "one-d.one.lazurio.io" };
  it.effect.each([
    { change: "host", rows: [work, movedChat] },
    { change: "temporary host", rows: [work, movedChat], restore: true },
    { change: "temporary access", rows: [work, { ...chatOnly, access: "service" }], restore: true },
    { change: "temporary removal", rows: [work], restore: true },
    { change: "temporary Apps", rows: [work, fourth], restore: true },
  ])("rejects a stale Chat-only choice after $change", ({ rows, restore }) =>
    Effect.gen(function* () {
      const panel = yield* panelTest;
      const original = [work, chatOnly];
      yield* panel.catalog.read(Effect.succeed(original));
      panel.openings.toggle();
      yield* Effect.flatten(panel.prepare);
      const sw = panel.switcher;
      yield* sw.toggle;
      yield* sw.move(1);
      const before = yield* sw.view;
      yield* panel.catalog.read(Effect.succeed(rows));
      if (restore) yield* panel.catalog.read(Effect.succeed(original));
      assert.deepStrictEqual(yield* sw.view, before);
      assert.isTrue(Option.isNone(yield* sw.choose));
      assert.isFalse((yield* sw.view).open);
      assert.isTrue(Option.isNone(yield* sw.choose));
      assert.strictEqual(panel.shown(), origin + "/");
      assert.strictEqual(panel.answers.length, 0);
      assert.deepStrictEqual(yield* panel.choose("D"), Option.some(fourth.id));
      yield* Effect.flatten(panel.prepare);
      assert.isUndefined(panel.shown());
      assert.strictEqual(panel.routes.length, 1);
      assert.isTrue(Option.isNone(panel.catalog.current().launchpadOf(fourth.id)));
      assert.strictEqual(
        Option.getOrThrow(panel.catalog.resolveTarget(fourth.id)).chatOrigin,
        "https://t3code." + (restore ? chatOnly : movedChat).baseHost,
      );
    }),
  );

  it.effect("losing A during a stale Chat-only choice closes A without opening a replacement", () =>
    Effect.gen(function* () {
      const panel = yield* panelTest;
      yield* panel.catalog.read(Effect.succeed([work, chatOnly]));
      panel.openings.toggle();
      yield* Effect.flatten(panel.prepare);
      yield* panel.switcher.toggle;
      yield* panel.switcher.move(1);
      yield* panel.catalog.read(Effect.succeed([{ ...work, apps: ["t3code"] }, movedChat]));
      assert.isUndefined(panel.shown());
      assert.isTrue(Option.isNone(yield* panel.switcher.choose));
      yield* panel.catalog.read(Effect.succeed([work, chatOnly]));
      assert.isTrue(Option.isNone(yield* panel.switcher.choose));
      assert.isUndefined(panel.shown());
      assert.strictEqual(panel.answers.length, 0);
      assert.strictEqual(panel.routes.length, 1);
    }),
  );

  const movedHost = { ...fourth, baseHost: "one-d.one.lazurio.io" };
  const changedAccess = { ...fourth, access: "service" };
  for (const phase of ["shown", "pending", "routing"]) {
    for (const { change, replacement, restore } of [
      { change: "origin", replacement: movedHost },
      { change: "access", replacement: changedAccess },
      { change: "temporary origin", replacement: movedHost, restore: true },
      { change: "temporary access", replacement: changedAccess, restore: true },
      { change: "equivalent", replacement: { ...fourth } },
    ]) {
      it.effect.each([0, 1, 2, 3])(
        `checks D's ${change} after %i moves while A is ${phase}`,
        (at) =>
          Effect.gen(function* () {
            const panel = yield* panelTest;
            const original = [work, next, third, fourth];
            yield* panel.catalog.read(Effect.succeed(original));
            panel.openings.toggle();
            const started = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const first = yield* Effect.forkChild(
              panel.prepareWith(
                Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
              ),
            );
            yield* Deferred.await(started);
            if (phase !== "routing") {
              yield* Deferred.succeed(release, undefined);
              const show = yield* Fiber.join(first);
              if (phase === "shown") yield* show;
            }

            const sw = panel.switcher;
            yield* sw.toggle;
            const view = yield* sw.view;
            const clicked = indexed(view.sections)
              .flatMap((section) => section.rows)
              .find(({ row }) => row.name === "D");
            if (!clicked) return assert.fail("expected D in the original menu");
            assert.strictEqual(clicked.index, 3);
            const moves = movesTo(view.cursor, clicked.index);
            for (let step = 0; step <= moves.length; step++) {
              if (step === at) {
                const before = yield* sw.view;
                yield* panel.catalog.read(Effect.succeed([work, next, third, replacement]));
                // No intermediate switcher read can be assumed between two catalog updates.
                if (restore) yield* panel.catalog.read(Effect.succeed(original));
                if (at === moves.length && change !== "access")
                  assert.deepStrictEqual(yield* sw.view, before);
              }
              const by = moves[step];
              if (by !== undefined) yield* sw.move(by);
            }
            const selected = yield* sw.choose;
            if (phase === "routing") yield* Deferred.succeed(release, undefined);
            if (phase !== "shown") yield* Effect.flatten(Fiber.join(first));
            if (change !== "equivalent") {
              assert.isTrue(Option.isNone(selected));
              assert.isTrue(Option.isNone(yield* sw.choose));
              assert.strictEqual(panel.answers.length, 0);
              assert.deepStrictEqual(panel.routes, [{ environmentId: work.id, access: "own" }]);
              assert.strictEqual(panel.shown(), origin + "/");
              yield* sw.close;
              assert.deepStrictEqual(yield* panel.choose("D"), Option.some(fourth.id));
            } else {
              assert.deepStrictEqual(selected, Option.some(fourth.id));
            }
            yield* Effect.flatten(panel.prepare);
            const finalHost = restore ? fourth.baseHost : replacement.baseHost;
            assert.strictEqual(panel.shown(), `https://launchpad.${finalHost}/`);
            assert.strictEqual(panel.routes.length, 2);
            assert.deepStrictEqual(panel.routes[1], {
              environmentId: fourth.id,
              access: change === "access" ? "service" : "own",
            });
          }),
      );
    }
  }

  it.effect("a stale mouse click cannot replace a visible panel or reopen a removed one", () =>
    Effect.gen(function* () {
      const panel = yield* panelTest;
      yield* panel.catalog.read(Effect.succeed([work, next, third]));
      panel.openings.toggle();
      yield* Effect.flatten(panel.prepare);
      yield* panel.switcher.toggle;
      const view = yield* panel.switcher.view;
      assert.strictEqual(view.sections[0]?.rows[1]?.name, "B");
      const moves = movesTo(view.cursor, 1);
      yield* panel.catalog.read(Effect.succeed([work, third]));
      for (const by of moves) yield* panel.switcher.move(by);
      const result = yield* panel.switcher.choose;
      assert.strictEqual(panel.answers.length, 0);
      assert.isTrue(Option.isNone(result));
      assert.isTrue(Option.isNone(yield* panel.switcher.choose));
      assert.strictEqual(panel.shown(), origin + "/");
      yield* panel.catalog.read(Effect.succeed([third]));
      assert.isUndefined(panel.shown());
      assert.isTrue(Option.isNone(yield* panel.switcher.choose));
      assert.isTrue(Option.isNone(yield* panel.switcher.panelEnvironment));
      assert.strictEqual(panel.answers.length, 0);
      assert.deepStrictEqual(panel.pages, [origin + "/"]);
    }),
  );

  it.effect.each(["shown", "pending"])(
    "stale Enter cannot redirect the %s panel from A to C",
    (phase) =>
      Effect.gen(function* () {
        const panel = yield* panelTest;
        yield* panel.catalog.read(Effect.succeed([work, next, third]));
        panel.openings.toggle();
        const original = yield* panel.prepare;
        if (phase === "shown") yield* original;
        yield* panel.switcher.toggle;
        yield* panel.switcher.move(1);
        const view = yield* panel.switcher.view;
        assert.strictEqual(view.sections[0]?.rows[view.cursor]?.name, "B");
        yield* panel.catalog.read(Effect.succeed([work, third]));
        const result = yield* panel.switcher.choose;
        assert.strictEqual(panel.answers.length, 0);
        assert.isTrue(Option.isNone(result));
        if (phase === "pending") yield* original;
        assert.strictEqual(panel.shown(), origin + "/");
        assert.deepStrictEqual(panel.pages, [origin + "/"]);
        assert.isFalse((yield* panel.switcher.view).open);
        assert.deepStrictEqual(yield* panel.choose("C"), Option.some(third.id));
        yield* Effect.flatten(panel.prepare);
        assert.deepStrictEqual(panel.pages, [origin + "/", "https://launchpad.c.one.lazurio.io/"]);
      }),
  );

  it.effect("only an explicit new choice can replace the pending target", () =>
    Effect.gen(function* () {
      const panel = yield* panelTest;
      panel.openings.toggle();
      const old = yield* panel.prepare;
      assert.deepStrictEqual(yield* panel.choose("B"), Option.some(next.id));
      const replacement = yield* panel.prepare;
      yield* panel.catalog.read(Effect.succeed([next]));
      yield* old;
      assert.isUndefined(panel.shown());
      yield* replacement;
      assert.deepStrictEqual(panel.pages, ["https://launchpad.b.one.lazurio.io/"]);
    }),
  );

  it.effect("never substitutes the first row for a rejected or Chat-only choice", () =>
    Effect.gen(function* () {
      const panel = yield* panelTest;
      yield* panel.catalog.read(Effect.succeed([work, { ...next, apps: ["t3code"] }]));
      assert.deepStrictEqual(yield* panel.choose("B"), Option.some(next.id));
      assert.isTrue(Option.isNone(yield* panel.page()));
      assert.deepStrictEqual(yield* panel.choose("A"), Option.some(work.id));
      assert.isTrue(Option.isNone(yield* panel.choose("absent")));
      assert.isNull((yield* panel.switcher.view).current);
      assert.isTrue(Option.isNone(yield* panel.page()));
    }),
  );

  it.effect("a late failed read cannot close a panel confirmed by a newer read", () =>
    Effect.gen(function* () {
      const panel = yield* panelTest;
      panel.openings.toggle();
      yield* Effect.flatten(panel.prepare);
      const started = yield* Deferred.make<void>();
      const held = yield* Deferred.make<ReadonlyArray<unknown>, string>();
      const old = yield* Effect.forkChild(
        Effect.flip(
          panel.catalog.read(
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(held))),
          ),
        ),
      );
      yield* Deferred.await(started);
      yield* panel.catalog.read(Effect.succeed([work]));
      yield* Deferred.fail(held, "offline");
      assert.strictEqual(yield* Fiber.join(old), "offline");
      assert.strictEqual(panel.shown(), origin + "/");
    }),
  );

  it.effect("a choice started during a directory failure cannot open Apps on recovery", () =>
    Effect.gen(function* () {
      const panel = yield* panelTest;
      yield* Effect.flip(panel.catalog.read(Effect.fail("offline")));
      yield* panel.switcher.toggle;
      yield* panel.switcher.move(1);
      yield* panel.catalog.read(Effect.succeed([work, next]));
      assert.isTrue(Option.isNone(yield* panel.switcher.choose));
      assert.isTrue(Option.isNone(yield* panel.page()));
      assert.strictEqual(panel.routes.length, 0);
      assert.deepStrictEqual(yield* panel.choose("B"), Option.some(next.id));
    }),
  );

  it.effect("closes on a failed read and waits for a new gesture after recovery", () =>
    Effect.gen(function* () {
      const panel = yield* panelTest;
      panel.openings.toggle();
      yield* Effect.flatten(panel.prepare);
      yield* Effect.flip(panel.catalog.read(Effect.fail("offline")));
      assert.isUndefined(panel.shown());
      assert.isTrue(Option.isNone(yield* panel.page()));
      yield* panel.catalog.read(Effect.succeed([work]));
      assert.strictEqual(panel.answers.length, 0);
      assert.isUndefined(panel.shown());
      panel.openings.toggle();
      yield* Effect.flatten(panel.prepare);
      assert.strictEqual(panel.shown(), origin + "/");
    }),
  );
});
