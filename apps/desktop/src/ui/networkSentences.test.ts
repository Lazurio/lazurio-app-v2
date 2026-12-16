import { assert, describe, it } from "@effect/vitest";

import { messages } from "./messages.ts";
import {
  networkBubbleSentence,
  networkHelpOf,
  signOutUnfinishedSentence,
} from "./networkSentences.ts";

describe("networkHelpOf", () => {
  const signedIn = {
    tailnetSource: "lazurio-auth" as const,
    account: "signed-in" as const,
    networksProblem: null,
    networksSkipped: [],
    tailnets: [],
  };

  it("explains a read not taken, while the saved networks stay in use", () => {
    for (const text of [messages.cs, messages.en]) {
      const help = networkHelpOf(
        {
          ...signedIn,
          networksProblem: { code: "inconsistent", status: 503, tailnets: [] },
        },
        text,
      );
      assert.include(help.message, text.networkBarSteps.notReadBecause.inconsistent);
      assert.strictEqual(help.detail, text.networkNotReadHelp);
      assert.notInclude(help.detail, text.networkMissing);
    }
  });

  it("names a network left out, while the person's other networks are in use", () => {
    for (const text of [messages.cs, messages.en]) {
      const help = networkHelpOf({ ...signedIn, networksSkipped: ["zoneless"] }, text);
      assert.include(help.message, "zoneless");
      assert.strictEqual(help.detail, text.networkSkippedHelp);
    }
  });

  it("says what the strip's label stands for: a read under way, a list without a network", () => {
    const text = messages.en;
    assert.deepStrictEqual(networkHelpOf({ ...signedIn, tailnetSource: "built-in" }, text), {
      message: text.networkBarSteps.reading,
      detail: text.networkMissing,
    });
    // A list without a network: the Overview first, where the membership begins, then Try again.
    assert.deepStrictEqual(networkHelpOf(signedIn, text), {
      message: text.networkBarSteps.empty,
      detail: text.networkEmptyHelp,
    });
  });

  it("says the sign-in brings the person's own networks while the built-in one runs", () => {
    const text = messages.cs;
    const signedOut = { ...signedIn, tailnetSource: "built-in", account: "signed-out" } as const;
    const running = { tailnet: "example", state: "running", addresses: [] } as const;
    assert.strictEqual(
      networkHelpOf({ ...signedOut, tailnets: [running] }, text).message,
      text.networkBarSteps.ownNetworks,
    );
    assert.deepStrictEqual(networkHelpOf(signedOut, text), {
      message: text.page.networkTitle,
      detail: text.networkMissing,
    });
  });

  it("keeps the general help where the account plays no part", () => {
    const text = messages.en;
    assert.deepStrictEqual(networkHelpOf({ ...signedIn, tailnetSource: "policy" }, text), {
      message: text.page.networkTitle,
      detail: text.networkMissing,
    });
    assert.deepStrictEqual(
      networkHelpOf({ ...signedIn, account: "signed-out", networksSkipped: ["zoneless"] }, text)
        .detail,
      text.networkMissing,
    );
  });
});

describe("networkBubbleSentence", () => {
  const status = {
    tailnetSource: "lazurio-auth" as const,
    account: "signed-out" as const,
    networksProblem: null,
    networksSkipped: [],
    tailnets: [],
  };
  const quiet = { signingIn: false, failed: false };

  it("says one sentence for a sign-in and for a session without the networks' scope", () => {
    for (const text of [messages.cs, messages.en]) {
      assert.strictEqual(
        networkBubbleSentence("sign-in", quiet, status, text),
        text.tabs.bubble.networkSignIn,
      );
      // scope-not-granted: the app is signed in, yet its session cannot read the networks.
      assert.strictEqual(
        networkBubbleSentence(
          "sign-in-again",
          quiet,
          { ...status, account: "needs-sign-in" },
          text,
        ),
        text.tabs.bubble.networkSignIn,
      );
    }
  });

  it("does not say the app is signed out, which a session without the scope is not", () => {
    assert.notMatch(messages.cs.tabs.bubble.networkSignIn, /není přihlášen|nepřihlášen/iu);
    assert.notMatch(messages.en.tabs.bubble.networkSignIn, /not signed in|signed out/iu);
  });
});

describe("signOutUnfinishedSentence", () => {
  it("explains local uncertainty without promising a completed sign-out", () => {
    for (const text of [messages.cs, messages.en]) {
      const blocked = signOutUnfinishedSentence("blocked", text);
      const unsaved = signOutUnfinishedSentence("unsaved", text);
      assert.match(blocked, /přihlaste se|sign in/iu);
      assert.match(unsaved, /restart/iu);
      for (const sentence of [blocked, unsaved]) {
        assert.notMatch(sentence, /jste odhlášeni|you are signed out|vyprší|expire/iu);
      }
    }
  });

  it("promises another attempt only while one comes, and names no cause it cannot know", () => {
    for (const text of [messages.cs, messages.en]) {
      const retrying = signOutUnfinishedSentence("retrying", text);
      const expires = signOutUnfinishedSentence("expires", text);
      assert.match(retrying, /zkusí znovu|try again/u);
      assert.notMatch(expires, /zkusí znovu|try again/u);
      // The state says only that Auth did not revoke, not why: it may have answered, and a mark
      // from an earlier run carries no cause.
      for (const sentence of [retrying, expires]) {
        assert.notMatch(sentence, /dostupn|reachable|Lazurio Auth/u);
      }
    }
  });
});
