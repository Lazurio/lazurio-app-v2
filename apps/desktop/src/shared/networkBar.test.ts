import { assert, describe, it } from "@effect/vitest";

import { networkBarShown, networkBarStep, offersSignIn } from "./networkBar.ts";

describe("what the main window says without the Organization's network", () => {
  it("offers the account's sign-in at a first start, and again when the session lacks the scope", () => {
    const first = networkBarStep({
      tailnetSource: "built-in",
      account: "signed-out",
      networksProblem: null,
      networksSkipped: [],
    });
    assert.strictEqual(first, "sign-in");
    assert.isTrue(offersSignIn(first));
    assert.strictEqual(
      networkBarStep({
        tailnetSource: "built-in",
        account: "needs-sign-in",
        networksProblem: null,
        networksSkipped: [],
      }),
      "sign-in-again",
    );
  });

  it("says the read is under way, or failed with a sign-in to try again", () => {
    const reading = networkBarStep({
      tailnetSource: "built-in",
      account: "signed-in",
      networksProblem: null,
      networksSkipped: [],
    });
    assert.strictEqual(reading, "reading");
    assert.isFalse(offersSignIn(reading));
    assert.strictEqual(
      networkBarStep({
        tailnetSource: "built-in",
        account: "signed-in",
        networksProblem: { code: "unavailable", status: 503, tailnets: [] },
        networksSkipped: [],
      }),
      "not-read",
    );
  });

  it("says an account's list names no network, and leaves IT's policy and a setting to help", () => {
    const empty = networkBarStep({
      tailnetSource: "lazurio-auth",
      account: "signed-in",
      networksProblem: null,
      networksSkipped: [],
    });
    assert.strictEqual(empty, "empty");
    // Once the Admin added the person, a sign-in reads the list again.
    assert.isTrue(offersSignIn(empty));
    for (const tailnetSource of ["policy", "user-setting", "development"] as const) {
      assert.strictEqual(
        networkBarStep({
          tailnetSource,
          account: "signed-out",
          networksProblem: null,
          networksSkipped: [],
        }),
        "help",
      );
    }
  });

  it("lets a saved empty list recover: signed out, a session without the scope, a failed read", () => {
    const saved = { tailnetSource: "lazurio-auth" } as const;
    assert.strictEqual(
      networkBarStep({
        ...saved,
        account: "signed-out",
        networksProblem: null,
        networksSkipped: [],
      }),
      "sign-in",
    );
    assert.strictEqual(
      networkBarStep({
        ...saved,
        account: "needs-sign-in",
        networksProblem: null,
        networksSkipped: [],
      }),
      "sign-in-again",
    );
    assert.strictEqual(
      networkBarStep({
        ...saved,
        account: "signed-in",
        networksProblem: { code: "unavailable", status: 503, tailnets: [] },
        networksSkipped: [],
      }),
      "not-read",
    );
  });
});

describe("networkBarStep for networks left out", () => {
  it("says which networks were left out when the account's list joins none of the others", () => {
    const step = networkBarStep({
      tailnetSource: "lazurio-auth",
      account: "signed-in",
      networksProblem: null,
      networksSkipped: ["zoneless"],
    });
    assert.strictEqual(step, "skipped");
    assert.isTrue(offersSignIn(step));
  });

  it("puts a failed read before left-out networks", () => {
    assert.strictEqual(
      networkBarStep({
        tailnetSource: "lazurio-auth",
        account: "signed-in",
        networksProblem: { code: "inconsistent", status: 503, tailnets: [] },
        networksSkipped: ["zoneless"],
      }),
      "not-read",
    );
  });
});

describe("networks that wait for the account's sign-in", () => {
  it("offers the sign-in whatever the networks' source, while the app is signed out", () => {
    for (const tailnetSource of ["policy", "user-setting", "lazurio-auth", "built-in"] as const) {
      assert.strictEqual(
        networkBarStep({
          tailnetSource,
          account: "signed-out",
          networksWaitForSignIn: true,
          networksProblem: null,
          networksSkipped: [],
        }),
        "sign-in",
      );
    }
    // A policy's networks that run (signed in) keep IT's help.
    assert.strictEqual(
      networkBarStep({
        tailnetSource: "policy",
        account: "signed-in",
        networksWaitForSignIn: false,
        networksProblem: null,
        networksSkipped: [],
      }),
      "help",
    );
  });
});

describe("another account than last time", () => {
  it("shows its step first, whatever the networks' source", () => {
    for (const tailnetSource of ["policy", "lazurio-auth", "built-in"] as const) {
      const status = {
        tailnetSource,
        networkMissing: false,
        account: "signed-in" as const,
        otherAccount: "Alena",
        networksProblem: null,
        networksSkipped: [],
      };
      assert.strictEqual(networkBarStep(status), "other-account");
      assert.isTrue(networkBarShown(status));
    }
  });
});

describe("networkBarShown", () => {
  const joined = {
    networkMissing: false,
    account: "signed-in" as const,
    networksProblem: null,
    networksSkipped: [],
  };

  it("shows the bar for a network left out while other networks are joined", () => {
    assert.isTrue(networkBarShown({ ...joined, networksSkipped: ["zoneless"] }));
    assert.strictEqual(
      networkBarStep({ tailnetSource: "lazurio-auth", ...joined, networksSkipped: ["zoneless"] }),
      "skipped",
    );
  });

  it("shows the bar for a read not taken while the saved networks stay joined", () => {
    const failed = {
      ...joined,
      networksProblem: { code: "unavailable" as const, status: 503, tailnets: [] },
    };
    assert.isTrue(networkBarShown(failed));
    assert.strictEqual(networkBarStep({ tailnetSource: "lazurio-auth", ...failed }), "not-read");
  });

  it("keeps the bar away while every network is joined, and shows it when none is", () => {
    assert.isFalse(networkBarShown(joined));
    assert.isFalse(
      networkBarShown({
        ...joined,
        account: "signed-out",
        networksProblem: { code: "unreachable", tailnets: [] },
      }),
    );
    assert.isTrue(networkBarShown({ ...joined, networkMissing: true }));
  });
});

describe("a sign-out the Lazurio account has not ended yet", () => {
  it("shows its step whatever the networks' source, and still offers the sign-in", () => {
    for (const tailnetSource of ["policy", "lazurio-auth", "built-in"] as const) {
      for (const signOutUnrevoked of ["retrying", "expires", "blocked", "unsaved"] as const) {
        const status = {
          tailnetSource,
          networkMissing: false,
          account: "signed-out" as const,
          networksWaitForSignIn: true,
          signOutUnrevoked,
          networksProblem: null,
          networksSkipped: [],
        };
        assert.strictEqual(networkBarStep(status), "sign-out-unfinished");
        assert.isTrue(networkBarShown(status));
      }
    }
    assert.isTrue(offersSignIn("sign-out-unfinished"));
    // Once signed in again, it is gone.
    assert.notStrictEqual(
      networkBarStep({
        tailnetSource: "lazurio-auth",
        account: "signed-in",
        networksProblem: null,
        networksSkipped: [],
      }),
      "sign-out-unfinished",
    );
  });
});
