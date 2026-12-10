import { assert, describe, it } from "@effect/vitest";

import { makePanelRequests } from "./PanelRequests.ts";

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
