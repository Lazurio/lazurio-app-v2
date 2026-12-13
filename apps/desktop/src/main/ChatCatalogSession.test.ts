import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { make } from "./ChatCatalogSession.ts";

const work = {
  id: "00000000-0000-4000-8000-000000000001",
  baseHost: "work.example.lazurio.io",
  kind: "work",
  apps: ["launchpad", "t3code"],
  state: "active",
};
const next = {
  ...work,
  id: "00000000-0000-4000-8000-000000000002",
  baseHost: "other.example.lazurio.io",
};
const origin = "https://launchpad.work.example.lazurio.io";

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
