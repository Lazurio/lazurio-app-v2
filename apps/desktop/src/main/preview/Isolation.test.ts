import { assert, describe, it } from "@effect/vitest";

import { assessStart as assess, type StartObservation } from "./Isolation.ts";

// Observations from a fictitious bundle and three unrelated containers.
// No path in this test is opened. No evidence is supplied by the app under test.
const name = "Lazurio App (Beta Electron)";
const root = "/fixture/Containers/io.lazurio.app.beta.electron/Data";
const profile = root + "/Profile";
const expected = { container: root, team: "DEMO", nestedCount: 2 };
const assessStart = (value: unknown) => assess(value, expected);
const sample: StartObservation = {
  source: "verified-entry",
  args: [],
  environment: {},
  bundleId: "io.lazurio.app.beta.electron",
  bundleName: name,
  productName: name,
  signature: "verified",
  team: "DEMO",
  nestedTeams: ["DEMO", "DEMO"],
  hardenedRuntime: true,
  libraryValidation: true,
  sandbox: true,
  networkEntitlements: [],
  networkAttempts: [],
  launchedHelpers: [],
  foreignKeychainAccess: [],
  alternateEntrypoints: [],
  redirectedPaths: [],
  nestedSandboxed: true,
  fusesMatch: true,
  ownerOnly: true,
  container: root,
  canonicalProfile: profile,
  session: profile + "/Session",
  cache: profile + "/Cache",
  logs: profile + "/Logs",
  crashes: profile + "/Crashes",
  lockDirectory: profile,
  keychainService: name + " Safe Storage",
  keychainAccount: name,
  sequence: ["validate", "select-profile", "electron", "verify-paths", "lock", "window"],
};

describe("offline preview launch evidence", () => {
  it("accepts only the separate container and its own single-instance lock", () => {
    assert.strictEqual(assessStart(sample), "isolated");
    for (const other of ["io.lazurio.app", "io.lazurio.app.beta.preview"]) {
      const container = "/fixture/Containers/" + other + "/Data";
      for (const change of [
        { bundleId: other },
        { container },
        { canonicalProfile: container + "/Profile" },
        { lockDirectory: container + "/Profile" },
        { session: container + "/Session" },
        { logs: container + "/Logs" },
        { cache: container + "/Cache" },
        { crashes: container + "/Crashes" },
      ]) {
        assert.strictEqual(assessStart({ ...sample, ...change }), "refused");
      }
    }
  });

  it("refuses direct invocation, inherited settings and late checks even with a valid signature", () => {
    for (const change of [
      { source: "direct" },
      { args: ["--user-data-dir=/fixture/other"] },
      { args: ["--show-native-chat"] },
      { environment: { LAZURIO_APP_NATIVE_CHAT: "true" } },
      { environment: { NODE_OPTIONS: "--inspect" } },
      { environment: { HOME: "/fixture/other" } },
      { environment: { LAZURIO_APP_E2E_USER_DATA: profile } },
      { sequence: ["electron", "validate", "select-profile", "verify-paths", "lock", "window"] },
      { sequence: ["validate", "select-profile", "electron", "lock", "verify-paths", "window"] },
      { sequence: ["validate", "select-profile", "electron", "verify-paths", "window"] },
      { sequence: [...sample.sequence, "helper"] },
    ]) {
      assert.strictEqual(assessStart({ ...sample, ...change }), "refused");
    }
  });

  it("checks a consistent report against independent container and signer expectations", () => {
    const lookalike = "/fixture/Containers/io.lazurio.app/Data" + root;
    const foreign = lookalike + "/Profile";
    assert.strictEqual(
      assessStart({
        ...sample,
        container: lookalike,
        canonicalProfile: foreign,
        lockDirectory: foreign,
        session: foreign + "/Session",
        logs: foreign + "/Logs",
        cache: foreign + "/Cache",
        crashes: foreign + "/Crashes",
      }),
      "refused",
    );
    assert.strictEqual(
      assessStart({ ...sample, team: "OTHER", nestedTeams: ["OTHER", "OTHER"] }),
      "refused",
    );
    assert.strictEqual(assessStart({ ...sample, nestedTeams: ["DEMO"] }), "refused");
  });

  it("does not mistake the bundle id for the Keychain namespace", () => {
    for (const other of ["Lazurio App", "Lazurio App (Beta)", "Electron"]) {
      for (const change of [
        { bundleName: other },
        { productName: other },
        { keychainAccount: other },
        { keychainService: other + " Safe Storage" },
      ]) {
        assert.strictEqual(assessStart({ ...sample, ...change }), "refused");
      }
    }
  });

  it("requires complete, consistent evidence and never relaxes a build protection", () => {
    for (const change of [
      { signature: "ad-hoc" },
      { team: "" },
      { nestedTeams: [] },
      { nestedTeams: ["DEMO", "OTHER"] },
      { hardenedRuntime: false },
      { libraryValidation: false },
      { sandbox: false },
      { networkEntitlements: ["client"] },
      { networkEntitlements: ["server"] },
      { networkAttempts: ["dns"] },
      { launchedHelpers: ["device"] },
      { foreignKeychainAccess: ["Lazurio App Safe Storage"] },
      { alternateEntrypoints: ["Electron"] },
      { redirectedPaths: ["Logs"] },
      { nestedSandboxed: false },
      { fusesMatch: false },
      { ownerOnly: false },
      { canonicalProfile: root + "/../Data/Profile" },
      { container: "/fixture/../Containers/io.lazurio.app.beta.electron/Data" },
    ]) {
      assert.strictEqual(assessStart({ ...sample, ...change }), "refused");
    }
    for (const field of Object.keys(sample)) {
      assert.strictEqual(assessStart({ ...sample, [field]: undefined }), "refused", field);
    }
    assert.strictEqual(assessStart(null), "refused");
    assert.strictEqual(assessStart({ ...sample, unknown: true }), "refused");
  });
});
