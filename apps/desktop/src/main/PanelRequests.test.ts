import { assert, describe, it } from "@effect/vitest";

import * as Option from "effect/Option";

import { makeCatalog } from "./NativeChatCatalog.ts";
import { makePanelOpenings, makePanelRequests } from "./PanelRequests.ts";

describe("the right panel's openings", () => {
  it("lets a request show its page once it has it", () => {
    const requests = makePanelRequests();
    const id = requests.toggle();
    assert.isDefined(id);
    assert.isTrue(requests.settle(id ?? -1));
    // Settled, it does not show its page twice.
    assert.isFalse(requests.settle(id ?? -1));
  });

  it("calls a waiting request off at a second toggle", () => {
    const requests = makePanelRequests();
    const id = requests.toggle() ?? -1;
    assert.isUndefined(requests.toggle());
    assert.isFalse(requests.settle(id));
  });

  it("opens only the latest request when an earlier, called-off one answers late", () => {
    const requests = makePanelRequests();
    const first = requests.toggle() ?? -1;
    requests.toggle();
    const second = requests.toggle() ?? -1;
    assert.notStrictEqual(second, first);
    // The first answers after the second was asked: it opens nothing.
    assert.isFalse(requests.settle(first));
    assert.isTrue(requests.settle(second));
  });

  it("keeps the latest request waiting when an earlier one fails late", () => {
    const requests = makePanelRequests();
    const first = requests.toggle() ?? -1;
    requests.toggle();
    const second = requests.toggle() ?? -1;
    requests.fail(first);
    assert.isTrue(requests.settle(second));
  });

  it("ends a request's wait when it fails, so the next toggle asks again", () => {
    const requests = makePanelRequests();
    const id = requests.toggle() ?? -1;
    requests.fail(id);
    assert.isDefined(requests.toggle());
  });

  it("calls off what waits when the window closes, so a reopened window's request alone opens", () => {
    const requests = makePanelRequests();
    const before = requests.toggle() ?? -1;
    requests.reset();
    const after = requests.toggle() ?? -1;
    assert.isFalse(requests.settle(before));
    assert.isTrue(requests.settle(after));
  });

  it("says whether a request waits", () => {
    const requests = makePanelRequests();
    assert.isFalse(requests.waiting());
    const id = requests.toggle() ?? -1;
    assert.isTrue(requests.waiting());
    requests.settle(id);
    assert.isFalse(requests.waiting());
  });
});

// A panel whose pages answer when the test says: each ask holds the Environment chosen at the time.
const heldPanel = (pageOf: (choice: string) => Option.Option<string> = Option.some) => {
  let chosen = "A";
  let shown: string | undefined;
  const asked: Array<{
    readonly environment: string;
    readonly answer: () => Promise<void>;
    readonly refuse: () => Promise<void>;
  }> = [];
  const showings: Array<string> = [];
  const failures: Array<unknown> = [];
  const openings = makePanelOpenings<string>({
    shown: () => shown !== undefined,
    page: () => {
      const environment = chosen;
      const { promise, resolve, reject } = Promise.withResolvers<Option.Option<string>>();
      asked.push({
        environment,
        refuse: async () => {
          reject(new Error("previous account detail"));
          await promise.catch(() => undefined);
        },
        // Answers, then lets the panel's own reaction to the answer run first.
        answer: async () => {
          resolve(pageOf(environment));
          await promise;
        },
      });
      return promise;
    },
    starting: () => undefined,
    show: (page) => {
      shown = page;
      showings.push(page);
    },
    close: () => {
      shown = undefined;
    },
    failed: (cause) => failures.push(cause),
  });
  return {
    openings,
    choose: (environment: string) => {
      chosen = environment;
      openings.environmentChanged();
    },
    asked: (environment: string) => asked.find((each) => each.environment === environment),
    shown: () => shown,
    showings,
    failures,
  };
};

describe("the right panel when another Environment is chosen while it opens", () => {
  it.each([
    { order: "B's page answers first, A's after it", first: "B", second: "A" },
    { order: "A's page answers first, B's after it", first: "A", second: "B" },
  ])("shows only B's page when $order", async ({ first, second }) => {
    const panel = heldPanel();
    panel.openings.toggle();
    // A's page is being had when the person chooses B.
    assert.isDefined(panel.asked("A"));
    panel.choose("B");
    assert.isDefined(panel.asked("B"));
    await panel.asked(first)?.answer();
    await panel.asked(second)?.answer();
    assert.strictEqual(panel.shown(), "B");
    assert.deepStrictEqual(panel.showings, ["B"]);
  });

  it("opens again on B when the panel showed A", async () => {
    const panel = heldPanel();
    panel.openings.toggle();
    await panel.asked("A")?.answer();
    assert.strictEqual(panel.shown(), "A");
    panel.choose("B");
    assert.isUndefined(panel.shown());
    await panel.asked("B")?.answer();
    assert.deepStrictEqual(panel.showings, ["A", "B"]);
  });

  it.each(["shown", "pending"])(
    "drops a %s page when switching to Chat without a Launchpad",
    async (phase) => {
      const a = {
        id: "00000000-0000-4000-8000-000000000001",
        kind: "work",
        state: "active",
        baseHost: "a.example.lazurio.io",
        apps: ["launchpad", "t3code"],
      };
      const b = {
        ...a,
        id: "00000000-0000-4000-8000-000000000002",
        baseHost: "b.example.lazurio.io",
        apps: ["t3code"],
      };
      const catalog = makeCatalog([a, b]);
      const panel = heldPanel((choice) => catalog.launchpadOf(choice === "A" ? a.id : b.id));
      panel.openings.toggle();
      const first = panel.asked("A");
      assert.isDefined(first);
      if (phase === "shown") {
        await first?.answer();
        assert.strictEqual(panel.shown(), "https://launchpad.a.example.lazurio.io");
      }
      panel.choose("B");
      assert.isUndefined(panel.shown());
      const next = panel.asked("B");
      assert.isDefined(next);
      await next?.answer();
      if (phase === "pending") await first?.answer();
      assert.isUndefined(panel.shown());
      assert.deepStrictEqual(
        panel.showings,
        phase === "shown" ? ["https://launchpad.a.example.lazurio.io"] : [],
      );
    },
  );

  it("stays closed on B when the panel was closed", () => {
    const panel = heldPanel();
    panel.choose("B");
    assert.isUndefined(panel.asked("B"));
    assert.isUndefined(panel.shown());
  });

  it("stays closed when no Environment page is available, and opens once one exists", async () => {
    let available: Option.Option<string> = Option.none();
    let shown: string | undefined;
    let firstAnswer: Promise<Option.Option<string>> | undefined;
    let secondAnswer: Promise<Option.Option<string>> | undefined;
    const openings = makePanelOpenings<string>({
      shown: () => shown !== undefined,
      page: () => {
        const answer = Promise.resolve(available);
        if (firstAnswer === undefined) firstAnswer = answer;
        else secondAnswer = answer;
        return answer;
      },
      starting: () => undefined,
      show: (page) => {
        shown = page;
      },
      close: () => {
        shown = undefined;
      },
      failed: () => undefined,
    });
    openings.toggle();
    await firstAnswer;
    assert.isUndefined(shown);
    available = Option.some("env-a");
    openings.toggle();
    await secondAnswer;
    assert.strictEqual(shown, "env-a");
  });
});

it.each(["pending", "shown"])(
  "discards the %s panel at sign-out without opening another",
  async (phase) => {
    const panel = heldPanel();
    panel.openings.toggle();
    const first = panel.asked("A");
    assert.isDefined(first);
    if (phase === "shown") await first?.answer();
    panel.openings.clear();
    panel.choose("B");
    if (phase === "pending") await first?.answer();
    assert.isUndefined(panel.shown());
    assert.isUndefined(panel.asked("B"));
    assert.deepStrictEqual(panel.showings, phase === "shown" ? ["A"] : []);
  },
);

it("ignores an old rejection after clearing while the next account opens its panel", async () => {
  const panel = heldPanel();
  panel.openings.toggle();
  panel.openings.clear();
  panel.choose("B");
  panel.openings.toggle();
  await panel.asked("A")?.refuse();
  await panel.asked("B")?.answer();
  assert.strictEqual(panel.shown(), "B");
  assert.deepStrictEqual(panel.failures, []);
});
