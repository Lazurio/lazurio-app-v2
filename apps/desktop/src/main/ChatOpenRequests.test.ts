import { assert, describe, it } from "@effect/vitest";

import * as Requests from "./ChatOpenRequests.ts";

const T = 20_000;
const R = 5_000;
const VIEW = 7;

// A clock and timers the test moves by hand; every order Chat gets, every panel move.
const harness = (listed: Set<string> = new Set(["A", "B", "C"])) => {
  let now = 0;
  let nextTimer = 0;
  const timers = new Map<number, { readonly at: number; readonly callback: () => void }>();
  const orders: Array<{ readonly viewId: number; readonly order: Requests.OpenOrder }> = [];
  const panel: Array<string> = [];
  const requests = Requests.make({
    now: () => now,
    setTimer: (callback, ms) => {
      nextTimer += 1;
      timers.set(nextTimer, { at: now + ms, callback });
      return nextTimer;
    },
    clearTimer: (timer) => {
      timers.delete(timer as number);
    },
    deadlineMs: T,
    commitReserveMs: R,
    failedShownMs: 8_000,
    send: (viewId, order) => orders.push({ viewId, order }),
    isListed: (id) => listed.has(id),
    opened: (id) => panel.push(id),
    changed: () => undefined,
  });
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.at <= until)
        .toSorted((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].callback();
    }
    now = until;
  };
  const kinds = () =>
    orders.map(({ order }) =>
      order.kind === "prepare"
        ? `prepare(${order.requestId},${order.environmentId})`
        : `${order.kind}(${order.requestId})`,
    );
  const answer = (kind: Requests.OpenAnswer["kind"], requestId: number, viewId = VIEW) =>
    requests.answer(viewId, { kind, requestId });
  return { requests, advance, kinds, answer, panel, listed };
};

describe("ChatOpenRequests", () => {
  it("opens a choice: prepare, ready, commit, opened, and only then the panel follows", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    assert.deepStrictEqual(h.requests.state(), { phase: "opening", environmentId: "B" });
    h.answer("ready", 1);
    assert.deepStrictEqual(h.requests.state(), { phase: "finishing", environmentId: "B" });
    assert.deepStrictEqual(h.panel, []);
    h.answer("opened", 1);
    assert.deepStrictEqual(h.kinds(), ["prepare(1,B)", "commit(1)"]);
    assert.deepStrictEqual(h.panel, ["B"]);
    assert.isNull(h.requests.state());
  });

  it("asks Chat also for the Environment it is in: no shortcut on the main process's side", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("A");
    assert.deepStrictEqual(h.kinds(), ["prepare(1,A)"]);
  });

  it("counts a queue's wait from the click: a choice prepared late is not committed", () => {
    const h = harness();
    h.requests.choose("B");
    h.advance(14_000);
    h.requests.viewReady(VIEW);
    h.advance(2_000);
    h.answer("ready", 1);
    assert.deepStrictEqual(h.kinds(), ["prepare(1,B)", "cancel(1)"]);
    assert.deepStrictEqual(h.requests.state(), { phase: "failed", environmentId: "B" });
    assert.deepStrictEqual(h.panel, []);
  });

  it("compares the real clock, not only the timer: ready past the reserve is cancelled", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    h.advance(T - R + 1);
    h.answer("ready", 1);
    assert.deepStrictEqual(h.kinds(), ["prepare(1,B)", "cancel(1)"]);
  });

  it("lets a newer choice replace an earlier one before its commit, at once", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    h.requests.choose("A");
    assert.deepStrictEqual(h.kinds(), ["prepare(1,B)", "cancel(1)", "prepare(2,A)"]);
    h.answer("ready", 1);
    h.answer("opened", 1);
    assert.deepStrictEqual(h.kinds(), ["prepare(1,B)", "cancel(1)", "prepare(2,A)"]);
    assert.deepStrictEqual(h.panel, []);
  });

  it("prepares a choice after a commit only once Chat confirmed the earlier cancel", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    h.answer("ready", 1);
    h.requests.choose("A");
    assert.deepStrictEqual(h.kinds(), ["prepare(1,B)", "commit(1)", "cancel(1)"]);
    h.answer("cancelled", 1);
    assert.deepStrictEqual(h.kinds(), ["prepare(1,B)", "commit(1)", "cancel(1)", "prepare(2,A)"]);
  });

  it("never waits for ever: without Chat's cancelled the choice fails at its own deadline", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    h.answer("ready", 1);
    h.advance(T);
    assert.deepStrictEqual(h.kinds(), ["prepare(1,B)", "commit(1)", "cancel(1)"]);
    h.requests.choose("A");
    h.advance(T);
    assert.deepStrictEqual(h.requests.state(), { phase: "failed", environmentId: "A" });
    // Chat answers again only now: the expired choice does not start by itself.
    h.answer("cancelled", 1);
    assert.deepStrictEqual(h.kinds(), ["prepare(1,B)", "commit(1)", "cancel(1)", "cancel(1)"]);
    // A new explicit choice can go on.
    h.requests.choose("A");
    assert.deepStrictEqual(h.kinds().at(-1), "prepare(2,A)");
  });

  it("sends a lost cancel again with the next choice, and only the cancel", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    h.answer("ready", 1);
    h.advance(T);
    h.requests.choose("C");
    h.requests.choose("A");
    assert.deepStrictEqual(h.kinds(), [
      "prepare(1,B)",
      "commit(1)",
      "cancel(1)",
      "cancel(1)",
      "cancel(1)",
    ]);
    h.answer("cancelled", 1);
    assert.deepStrictEqual(h.kinds().at(-1), "prepare(2,A)");
  });

  it("follows a late opened while no newer choice waits, and its cancelled takes nothing back", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    h.answer("ready", 1);
    h.advance(T);
    assert.deepStrictEqual(h.requests.state(), { phase: "failed", environmentId: "B" });
    h.answer("opened", 1);
    assert.deepStrictEqual(h.panel, ["B"]);
    assert.isNull(h.requests.state());
    h.answer("cancelled", 1);
    assert.deepStrictEqual(h.panel, ["B"]);
  });

  it("keeps the panel on a late opened when a newer choice waits", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    h.answer("ready", 1);
    h.requests.choose("A");
    h.answer("opened", 1);
    assert.deepStrictEqual(h.panel, []);
    h.answer("cancelled", 1);
    h.answer("ready", 2);
    h.answer("opened", 2);
    assert.deepStrictEqual(h.panel, ["A"]);
  });

  it("takes one opened per request: a duplicate moves nothing", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    h.answer("ready", 1);
    h.answer("opened", 1);
    h.answer("opened", 1);
    h.answer("ready", 1);
    assert.deepStrictEqual(h.panel, ["B"]);
    assert.deepStrictEqual(h.kinds(), ["prepare(1,B)", "commit(1)"]);
  });

  it("ignores an opened without a commit, and answers of another view or request", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    h.answer("opened", 1);
    h.answer("ready", 1, 99);
    h.answer("ready", 2);
    h.answer("cancelled", 0);
    assert.deepStrictEqual(h.panel, []);
    assert.deepStrictEqual(h.kinds(), ["prepare(1,B)"]);
    assert.deepStrictEqual(h.requests.state(), { phase: "opening", environmentId: "B" });
  });

  it("ends quietly when Chat itself ends a request (the person moved), the panel stays", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    h.answer("ready", 1);
    h.answer("cancelled", 1);
    assert.isNull(h.requests.state());
    assert.deepStrictEqual(h.panel, []);
  });

  it("says a choice failed when Chat could not open it", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    h.answer("failed", 1);
    assert.deepStrictEqual(h.requests.state(), { phase: "failed", environmentId: "B" });
    h.advance(8_000);
    assert.isNull(h.requests.state());
  });

  it("ends a request with its document, and a waiting choice goes to the next view", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    h.answer("ready", 1);
    h.requests.choose("A");
    h.requests.viewGone(VIEW);
    assert.deepStrictEqual(h.kinds().at(-1), "cancel(1)");
    h.requests.viewReady(8);
    assert.deepStrictEqual(h.kinds().at(-1), "prepare(2,A)");
    h.answer("opened", 1);
    h.answer("ready", 2, 8);
    h.answer("opened", 2, 8);
    assert.deepStrictEqual(h.panel, ["A"]);
  });

  it("stops a choice whose Environment left the catalog, and never moves the panel to it", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    h.listed.delete("B");
    h.requests.catalogChanged();
    assert.deepStrictEqual(h.kinds(), ["prepare(1,B)", "cancel(1)"]);
    h.listed.add("B");
    h.requests.choose("C");
    h.answer("ready", 2);
    h.listed.delete("C");
    h.requests.catalogChanged();
    h.answer("opened", 2);
    assert.deepStrictEqual(h.panel, []);
  });

  it("drops everything on sign-out: no old answer takes the next account's choice", () => {
    const h = harness();
    h.requests.viewReady(VIEW);
    h.requests.choose("B");
    h.answer("ready", 1);
    h.requests.signedOut();
    assert.isNull(h.requests.state());
    h.requests.viewReady(9);
    h.requests.choose("A");
    h.answer("opened", 1);
    h.answer("ready", 1, 9);
    assert.deepStrictEqual(h.kinds().at(-1), "prepare(2,A)");
    assert.deepStrictEqual(h.panel, []);
  });
});
