import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import type { ChatAccountSnapshot } from "./AuthClient.ts";
import { personalChatCandidate, type CandidateInput } from "./PersonalChatCandidate.ts";
import { personalChatReads } from "./PersonalChatReads.ts";
import {
  beforePersonalEntry,
  makePersonalSelection,
  observePersonalRoute,
} from "./PersonalChatTiming.ts";

type Host = Parameters<typeof beforePersonalEntry>[0];
type Selection = Parameters<typeof beforePersonalEntry>[1];
type Reply = Parameters<typeof personalChatReads>[0];
type Binding = Selection["binding"];
const session = Symbol();
const account = { issuer: "example", subject: "one" };
const verified: ChatAccountSnapshot = {
  status: "verified",
  account: Option.some(account),
  sessionId: Option.some("first"),
};
const x = {
  id: "bbbb2222-2222-4222-8222-222222222222",
  network: "example-shared",
  baseHost: "example-owner.lazurio.io",
  pairingOrigin: "https://t3code.example-owner.lazurio.io",
};
const y = {
  id: "cccc3333-3333-4333-8333-333333333333",
  network: "zone-green",
  baseHost: "other-owner.lazurio.io",
  pairingOrigin: "https://t3code.other-owner.lazurio.io",
};
const binding = (row: typeof x): Binding => ({
  ...account,
  session,
  authSessionId: "first",
  tailnet: row.network,
  controlUrl: `https://headscale.${row.network}.lazurio.io`,
  target: { id: row.id, origin: row.pairingOrigin, source: "direct" },
});
const directory = {
  schema: "lazurio.environment-directory.v1",
  legacyPersonal: "v1",
  environments: [],
  personal: [x, y].map((row) => ({
    record: "valid",
    environment: {
      ...row,
      kind: "personal",
      source: "personal-owner",
      state: "active",
      apps: ["t3code"],
    },
  })),
};
const route = (row: typeof x, zone: string, id: string) => ({
  tailnet: row.network,
  controlUrl: binding(row).controlUrl,
  organizations: [{ id }],
  domains: [zone, row.baseHost],
  legacyPersonalRoutes: [{ id: row.id, baseHost: row.baseHost, pairingOrigin: row.pairingOrigin }],
});
const one = route(x, "example-org-a.lazurio.io", "11111111-1111-4111-8111-111111111111");
const two = {
  ...one,
  organizations: [...one.organizations, { id: "22222222-2222-4222-8222-222222222222" }],
  domains: ["example-org-a.lazurio.io", "example-org-b.lazurio.io", x.baseHost],
};
const green = route(y, "example-org-c.lazurio.io", "33333333-3333-4333-8333-333333333333");
const networks = (...rows: readonly unknown[]) => ({
  schema: "lazurio.network-directory.v1",
  legacyPersonal: "v1",
  networks: rows,
});
const both = networks(one, green);
const running: CandidateInput["running"] = [two, green].map((row) => ({
  tailnet: row.tailnet,
  controlUrl: row.controlUrl,
  domains: row.domains,
  source: "explicit",
  state: "running",
}));
const reply = (s: Selection, body: unknown, status: Reply["status"] = 200): Reply => ({
  started: s.started,
  requested: true,
  redirected: false,
  status,
  body,
});

const setup = () => {
  const X = binding(x),
    Y = binding(y);
  const live = new Set([X, Y]);
  const choices = makePersonalSelection();
  const checks: Selection[] = [];
  const calls: string[] = [];
  let snapshot = verified;
  let routes = running;
  const host: Host = {
    currentAccount: Effect.sync(() => snapshot),
    live: (b) => live.has(b),
    retire: (b) => {
      live.delete(b);
      if (choices.selected()?.binding === b) choices.clear();
    },
    selected: choices.selected,
    running: () => routes,
    checkOwner: (s) => {
      checks.push(s);
    },
    issue: (dispatch) =>
      Effect.sync(() => {
        calls.push(dispatch.side);
        return {
          dispatch,
          reply: reply(dispatch.selection, dispatch.side === "catalog" ? directory : both),
        };
      }),
  };
  return {
    X,
    Y,
    live,
    host,
    checks,
    calls,
    ...choices,
    signIn: (next: ChatAccountSnapshot) => {
      snapshot = next;
    },
    configure: (next: CandidateInput["running"]) => {
      routes = next;
    },
  };
};

// Hold a real dispatch open without sleeps or retries. Later choices can finish first.
const hold = Effect.fn("hold")(function* (
  host: Host,
  selection: Selection,
  side: "catalog" | "networks",
) {
  const asked = yield* Deferred.make<void>();
  const answer = yield* Deferred.make<Reply>();
  const fiber = yield* Effect.forkChild(
    beforePersonalEntry(
      {
        ...host,
        issue: (dispatch) => {
          if (dispatch.side !== side) return host.issue(dispatch);
          return Deferred.succeed(asked, undefined).pipe(
            Effect.andThen(Deferred.await(answer)),
            Effect.map((reply) => ({ dispatch, reply })),
          );
        },
      },
      selection,
    ),
  );
  yield* Deferred.await(asked);
  return {
    finish: (body: unknown, status: Reply["status"] = 200) =>
      Deferred.succeed(answer, reply(selection, body, status)).pipe(
        Effect.andThen(Fiber.join(fiber)),
      ),
  };
});

describe("personal Chat read timing", () => {
  it.effect(
    "withdraws X from its completed network read while the new catalog for Y is pending",
    () =>
      Effect.gen(function* () {
        const h = setup();
        const old = yield* hold(h.host, h.select(h.X), "networks");
        const next = h.select(h.Y);
        const waiting = yield* hold(h.host, next, "catalog");
        assert.strictEqual(yield* old.finish(networks(green)), "withdrawn");
        assert.isFalse(h.live.has(h.X));
        assert.isTrue(h.live.has(h.Y));
        assert.strictEqual(h.selected(), next);
        assert.deepStrictEqual(h.checks, []);
        assert.strictEqual(yield* waiting.finish(directory), "owner-check-only");
        assert.deepStrictEqual(h.checks, [next]);
      }),
  );

  it.effect("withdraws only X when its read finishes after the new choice Y", () =>
    Effect.gen(function* () {
      const h = setup();
      const old = yield* hold(h.host, h.select(h.X), "networks");
      const next = h.select(h.Y);
      assert.strictEqual(yield* beforePersonalEntry(h.host, next), "owner-check-only");
      assert.strictEqual(yield* old.finish(networks(green)), "withdrawn");
      assert.isFalse(h.live.has(h.X));
      assert.isTrue(h.live.has(h.Y));
      assert.strictEqual(h.selected(), next);
      assert.deepStrictEqual(h.checks, [next]);
    }),
  );

  it.effect.each(["catalog", "networks"] as const)(
    "cannot retarget a delayed %s reply, even after X to Y to X",
    (side) =>
      Effect.gen(function* () {
        const h = setup();
        const first = h.select(h.X);
        const delayed = yield* hold(h.host, first, side);
        const second = h.select(h.Y);
        assert.notStrictEqual(second.started.attempt, first.started.attempt);
        assert.strictEqual(yield* beforePersonalEntry(h.host, second), "owner-check-only");
        const back = h.select(h.X);
        assert.notStrictEqual(back.started.attempt, first.started.attempt);
        assert.strictEqual(yield* delayed.finish(side === "catalog" ? directory : both), "stale");
        assert.deepStrictEqual(h.checks, [second]);
        assert.strictEqual(yield* beforePersonalEntry(h.host, back), "owner-check-only");
        assert.deepStrictEqual(h.checks, [second, back]);
      }),
  );

  it.effect.each(["catalog", "networks"] as const)(
    "refuses both prefetched replies across a switch, %s first",
    (first) =>
      Effect.gen(function* () {
        const h = setup();
        const old = h.select(h.X);
        const later = yield* hold(h.host, old, "catalog");
        const now = h.select(h.Y);
        const catalog = later.finish(directory);
        const routing = observePersonalRoute(h.host, old, reply(old, both));
        if (first === "catalog") {
          assert.strictEqual(yield* catalog, "stale");
          assert.strictEqual(yield* routing, "still-listed");
        } else {
          assert.strictEqual(yield* routing, "still-listed");
          assert.strictEqual(yield* catalog, "stale");
        }
        const pair = personalChatReads(reply(old, directory), reply(old, both));
        const decide = (s: Selection) =>
          personalChatCandidate({ ...pair, current: s.started, target: h.Y.target, running });
        // Both rows are valid. Reusing the earlier attempt alone would let Y through.
        assert.strictEqual(decide(old), "candidate-for-owner-verification");
        assert.strictEqual(decide(now), "stale-read");
        assert.deepStrictEqual(h.calls, []);
        assert.deepStrictEqual(h.checks, []);
        assert.strictEqual(yield* beforePersonalEntry(h.host, now), "owner-check-only");
        assert.deepStrictEqual(h.calls, ["catalog", "networks"]);
        assert.deepStrictEqual(h.checks, [now]);
      }),
  );
});

describe("entry and independent network observations", () => {
  it.effect(
    "starts a new network read after the catalog even if an earlier read completes later",
    () =>
      Effect.gen(function* () {
        const h = setup();
        const s = h.select(h.X);
        const earlier = reply(s, both);
        const pending = yield* hold(h.host, s, "catalog");
        assert.deepStrictEqual(h.calls, []);
        assert.strictEqual(yield* observePersonalRoute(h.host, s, earlier), "still-listed");
        assert.deepStrictEqual(h.checks, []);
        assert.strictEqual(yield* pending.finish(directory), "owner-check-only");
        assert.deepStrictEqual(h.calls, ["networks"]);
        assert.deepStrictEqual(h.checks, [s]);
      }),
  );

  it.effect("refuses an earlier dispatch in the same attempt, even with matching data", () =>
    Effect.gen(function* () {
      const h = setup();
      const s = h.select(h.X);
      const earlier = { side: "networks", selection: s } as const;
      const result = yield* beforePersonalEntry(
        {
          ...h.host,
          issue: (d) =>
            d.side === "catalog"
              ? h.host.issue(d)
              : Effect.succeed({ dispatch: earlier, reply: reply(s, both) }),
        },
        s,
      );
      assert.strictEqual(result, "stale");
      assert.deepStrictEqual(h.checks, []);
    }),
  );

  it.effect.each([200, 503])(
    "withdraws X before its pending catalog returns %i and leaves Y available",
    (status) =>
      Effect.gen(function* () {
        const h = setup();
        const s = h.select(h.X);
        const old = yield* hold(h.host, s, "catalog");
        const loss = reply(s, networks(green));
        assert.strictEqual(yield* observePersonalRoute(h.host, s, loss), "withdrawn");
        assert.isFalse(h.live.has(h.X));
        assert.isTrue(h.live.has(h.Y));
        assert.strictEqual(yield* old.finish(directory, status), "stale");
        assert.deepStrictEqual(h.calls, []);
        const next = h.select(h.Y);
        assert.strictEqual(yield* beforePersonalEntry(h.host, next), "owner-check-only");
        assert.deepStrictEqual(h.checks, [next]);
      }),
  );

  it.effect("does not restore X from a late success after two, one, zero and one memberships", () =>
    Effect.gen(function* () {
      const h = setup();
      const first = h.select(h.X);
      const start = yield* hold(h.host, first, "networks");
      assert.strictEqual(yield* start.finish(networks(two, green)), "owner-check-only");
      const single = h.select(h.X);
      assert.strictEqual(yield* beforePersonalEntry(h.host, single), "owner-check-only");
      const old = h.select(h.X);
      const pending = yield* hold(h.host, old, "networks");
      const zero = h.select(h.X);
      const latest = yield* hold(h.host, zero, "networks");
      assert.strictEqual(yield* latest.finish(networks(green)), "withdrawn");
      assert.deepStrictEqual(h.checks, [first, single]);
      const replacement = binding(x);
      h.live.add(replacement);
      const back = h.select(replacement);
      assert.strictEqual(yield* beforePersonalEntry(h.host, back), "owner-check-only");
      assert.strictEqual(yield* pending.finish(both), "stale");
      assert.strictEqual(yield* observePersonalRoute(h.host, old, reply(old, networks())), "stale");
      assert.isTrue(h.live.has(replacement));
      assert.deepStrictEqual(h.checks, [first, single, back]);
    }),
  );

  it.effect("distinguishes empty lists from unavailable or malformed replies", () =>
    Effect.gen(function* () {
      const h = setup();
      const s = h.select(h.X);
      const empty = { schema: directory.schema, legacyPersonal: "v1", environments: [] };
      const dropped = yield* hold(h.host, s, "catalog");
      assert.strictEqual(yield* dropped.finish(empty, 503), "catalog-unavailable");
      const absent = yield* hold(h.host, h.select(h.X), "catalog");
      assert.strictEqual(yield* absent.finish(empty), "not-listed");
      assert.deepStrictEqual(h.calls, []);
      const down = h.select(h.X);
      const waiting = yield* hold(h.host, down, "networks");
      assert.strictEqual(yield* waiting.finish(networks(), 503), "networks-unavailable");
      for (const result of [
        reply(down, {}),
        reply(down, { ...networks(), networks: null }),
        reply(down, networks(), "pending"),
        reply(down, { schema: both.schema, networks: [] }),
        reply(down, networks(), 503),
      ]) {
        assert.strictEqual(yield* observePersonalRoute(h.host, down, result), "unknown");
      }
      assert.isTrue(h.live.has(h.X));
      assert.strictEqual(
        yield* observePersonalRoute(h.host, down, reply(down, networks())),
        "withdrawn",
      );
      assert.deepStrictEqual(h.checks, []);
    }),
  );

  it.effect.each(["catalog", "networks"] as const)(
    "checks the live sign-in after the %s wait",
    (side) =>
      Effect.gen(function* () {
        const h = setup();
        const s = h.select(h.X);
        const pending = yield* hold(h.host, s, side);
        h.signIn({ ...verified, sessionId: Option.some("next") });
        assert.strictEqual(
          yield* pending.finish(side === "catalog" ? directory : networks()),
          "stale",
        );
        assert.isTrue(h.live.has(h.X));
        assert.deepStrictEqual(h.calls, side === "catalog" ? [] : ["catalog"]);
        assert.deepStrictEqual(h.checks, []);
      }),
  );

  it.effect(
    "refuses a different issuer, subject or unverified account even if session IDs match",
    () =>
      Effect.gen(function* () {
        const h = setup();
        for (const next of [
          { ...verified, account: Option.some({ ...account, issuer: "other" }) },
          { ...verified, account: Option.some({ ...account, subject: "two" }) },
          { ...verified, status: "unverified" as const },
        ]) {
          h.signIn(verified);
          const pending = yield* hold(h.host, h.select(h.X), "networks");
          h.signIn(next);
          assert.strictEqual(yield* pending.finish(both), "stale");
        }
        assert.deepStrictEqual(h.checks, []);
      }),
  );

  it.effect("checks the running route at handoff, including a network still awaiting start", () =>
    Effect.gen(function* () {
      const h = setup();
      for (const routes of [
        [],
        [{ ...one, source: "explicit", state: "unavailable" }],
        [{ ...one, source: "fallback", state: "running" }],
      ] as const) {
        h.configure(running);
        const p = yield* hold(h.host, h.select(h.X), "networks");
        h.configure(routes);
        assert.strictEqual(yield* p.finish(both), "not-running");
      }
      assert.deepStrictEqual(h.checks, []);
      h.configure(running);
      const back = h.select(h.X);
      assert.strictEqual(yield* beforePersonalEntry(h.host, back), "owner-check-only");
      assert.deepStrictEqual(h.checks, [back]);
    }),
  );
});
