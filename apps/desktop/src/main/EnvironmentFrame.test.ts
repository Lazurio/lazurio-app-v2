import { assert, describe, it } from "@effect/vitest";

import { frameOf } from "./EnvironmentFrame.ts";
import type { SwitcherEnvironment } from "./EnvironmentSwitcher.ts";

const environment = (
  kind: SwitcherEnvironment["kind"],
  access: SwitcherEnvironment["access"],
  organization: string | null = "Ukázková Organizace",
): SwitcherEnvironment =>
  organization === null
    ? { environmentId: "e", name: "Týmové Prostředí", kind, access }
    : { environmentId: "e", name: "Týmové Prostředí", kind, access, organization };

describe("the 0248 frame", () => {
  it("is blue around the person's Team Environment, which they share", () => {
    assert.deepStrictEqual(frameOf(environment("team", "own")), {
      tone: "blue",
      environment: "Týmové Prostředí · Ukázková Organizace",
    });
  });

  it.each([
    { case: "someone else's Work Environment", kind: "work" as const },
    { case: "someone else's Team Environment, red over blue", kind: "team" as const },
  ])("is red around $case", ({ kind }) => {
    assert.strictEqual(frameOf(environment(kind, "service"))?.tone, "red");
  });

  it.each([
    { kind: "personal" as const },
    { kind: "work" as const },
    { kind: "services" as const },
    { kind: "automated" as const },
  ])("is none around the person's own $kind Environment", ({ kind }) => {
    assert.isNull(frameOf(environment(kind, "own")));
  });

  it("names an Environment without an Organization by its name alone, and none without one", () => {
    assert.strictEqual(frameOf(environment("team", "own", null))?.environment, "Týmové Prostředí");
    assert.isNull(frameOf(undefined));
  });
});
