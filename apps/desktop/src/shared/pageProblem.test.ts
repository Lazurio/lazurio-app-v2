import { assert, describe, it } from "@effect/vitest";

import {
  firstTargetOf,
  pageKindOf,
  problemOf,
  problemQuery,
  reasonOf,
  servingTailnetOf,
  signInProviderName,
  waitingQuery,
  withFirstTarget,
  type PageProblem,
} from "./pageProblem.ts";

describe("pageProblem", () => {
  it("reads back every problem from the address it writes", () => {
    const problems: ReadonlyArray<PageProblem> = [
      { kind: "waiting", code: -111, host: "launchpad.ada.example-org.lazurio.io" },
      {
        kind: "waiting",
        code: -111,
        host: "launchpad.ada.example-org.lazurio.io",
        tailnet: "example-org",
      },
      { kind: "failed", code: -324, host: "launchpad.ada.example-org.lazurio.io" },
      { kind: "slow", host: "launchpad.ada.example-org.lazurio.io" },
      { kind: "network", code: -105, host: "launchpad.ada.example-org.lazurio.io" },
      { kind: "proxy", host: "launchpad.ada.example-org.lazurio.io" },
      { kind: "refused", host: "evil.example" },
      { kind: "browser", host: "docs.example" },
      { kind: "sign-in-provider", host: "accounts.google.com" },
      { kind: "sign-in-external", host: "sso.corp.example", canReturn: true },
      { kind: "sign-in-external", host: "sso.corp.example", canReturn: false },
      { kind: "sign-in-required" },
      { kind: "sign-in-callback-refused" },
      { kind: "crashed" },
      { kind: "crashed", host: "deals.example-org.lazurio.app" },
    ];
    for (const problem of problems)
      assert.deepStrictEqual(problemOf(problemQuery(problem)), problem);
    assert.deepStrictEqual(problemOf(problemQuery({ kind: "crashed", host: "" })), {
      kind: "crashed",
    });
  });

  it("finds no problem in an address without one, or with a code that is not a number", () => {
    assert.isUndefined(problemOf(""));
    assert.isUndefined(problemOf("?problem=other"));
    assert.isUndefined(problemOf("?problem=failed&code=x"));
  });

  it("keeps the tailnet that serves a waiting page, also before any failure", () => {
    assert.strictEqual(servingTailnetOf(waitingQuery("example-org")), "example-org");
    assert.strictEqual(waitingQuery(undefined), "");
    assert.isUndefined(servingTailnetOf(""));
  });

  it("encodes and reads back the First page target for Environment panels vs Overview", () => {
    assert.strictEqual(firstTargetOf(""), "overview");
    assert.strictEqual(withFirstTarget("?problem=failed", "overview"), "?problem=failed");
    const envQuery = withFirstTarget(
      problemQuery({ kind: "failed", code: -105, host: "broken.env.example.lazurio.io" }),
      "environment",
    );
    assert.strictEqual(firstTargetOf(envQuery), "environment");
    assert.deepStrictEqual(problemOf(envQuery), {
      kind: "failed",
      code: -105,
      host: "broken.env.example.lazurio.io",
    });
    assert.strictEqual(firstTargetOf(withFirstTarget("", "environment")), "environment");
  });

  it("words a failed load by its network error", () => {
    assert.strictEqual(reasonOf(-202), "certificate");
    assert.strictEqual(reasonOf(-111), "connection");
    assert.strictEqual(reasonOf(-324), "connection");
    assert.strictEqual(reasonOf(-310), "redirects");
    assert.strictEqual(reasonOf(-105), "not-found");
    assert.strictEqual(reasonOf(-118), "timeout");
    assert.strictEqual(reasonOf(-20), "other");
  });

  it("names known external sign-in providers and falls back to the host", () => {
    assert.strictEqual(signInProviderName("accounts.google.com"), "Google");
    assert.strictEqual(signInProviderName("ACCOUNTS.GOOGLE.COM."), "Google");
    assert.strictEqual(signInProviderName("appleid.apple.com"), "Apple");
    assert.strictEqual(
      signInProviderName("login.microsoftonline.com"),
      "login.microsoftonline.com",
    );
  });

  it("classifies Lazurio hosts into Environment, Application, Overview, or general page", () => {
    assert.strictEqual(pageKindOf("launchpad.ada.example-org.lazurio.io"), "environment");
    assert.strictEqual(pageKindOf("ADA.EXAMPLE-ORG.LAZURIO.IO."), "environment");
    assert.strictEqual(pageKindOf("deals.example-org.lazurio.app"), "application");
    assert.strictEqual(pageKindOf("DEALS.EXAMPLE-ORG.LAZURIO.APP."), "application");
    assert.strictEqual(pageKindOf("dashboard.lazurio.ai"), "overview");
    assert.strictEqual(pageKindOf("DASHBOARD.LAZURIO.AI."), "overview");

    for (const host of [
      undefined,
      "",
      "auth.lazurio.ai",
      "github.com",
      "127.0.0.1",
      "lazurio.app",
      "lazurio.io",
      ".lazurio.app",
      ".lazurio.io",
      "evil-lazurio.app",
      "evil-lazurio.io",
      "deals.example-org.lazurio.app.attacker.example",
      "launchpad.ada.example-org.lazurio.io.attacker.example",
    ]) {
      assert.strictEqual(pageKindOf(host), "page", String(host));
    }
  });
});
