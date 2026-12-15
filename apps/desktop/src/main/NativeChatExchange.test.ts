// @effect-diagnostics-next-line nodeBuiltinImport:off - Build synthetic inputs for the independent fixed vectors.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import * as Redacted from "effect/Redacted";

import { matchesNativeChatExchange, type ExchangeInput } from "./NativeChatExchange.ts";

const digest = (s: string) => NodeCrypto.createHash("sha256").update(s).digest("base64url");
const header = "X-Lazurio-Native-Chat-Confirmation";
// Fixed answers computed independently of the verifier. All inputs are synthetic.
const proven = "v2.RxJhLAeW6xERHlJhr9v1K6sj15w8lR0_zahdogjndCE";
const personal = "v2.4YUKdnwqfcwn4nbTCoLKkpkZHAF0rj78Go8rfPhiQ7c";
const old = "v1.exDsE1cNo2V2p3Uk9P0w_Kh4NJiKFllkSbVm1p5Jd_Q";
const start = 1_800_000_000_000;
const installationId = "33333333-3333-4333-8333-333333333333";
const otherId = "44444444-4444-4444-8444-444444444444";
const authorization = {
  version: 1,
  pairingAttemptHash: digest("AAECAwQFBgcICQoLDA0ODw"),
  hosting: "environment-demo",
  origin: "https://t3code.demo.test.lazurio.io",
  subject: "11111111-1111-4111-8111-111111111111",
  organization: "22222222-2222-4222-8222-222222222222",
  grant: "assignee",
  authorization_duration_continuity: "proven",
  authorization_duration: "v1:" + digest("fixture-duration"),
} as const;
const host = {
  operation: "native-v1",
  authSessionId: "test-session",
  environmentId: otherId,
  origin: authorization.origin,
  subject: authorization.subject,
  grant: authorization.grant,
  organization: authorization.organization,
  pairingAttemptHash: authorization.pairingAttemptHash,
  jkt: digest("fixture-key"),
  startedAtMs: start,
  previous: null,
} as const;
const pairing = {
  authorization,
  credential: Redacted.make("ABCD2345EFGH"),
  expiresAtMs: start + 60_000,
  leaseExpiresAtMs: start + 240_000,
  sessionExpiresAtMs: start + 28_800_000,
};
const response = {
  status: 200,
  rawHeaders: [header, proven],
  tokenType: "DPoP",
  accessToken: Redacted.make("fixture-token"),
  expiresIn: 230,
};
const input = {
  host,
  current: host,
  pairing,
  response,
  installationId,
  nowMs: start + 1,
} satisfies ExchangeInput;
const personalHost = { ...host, organization: null };
const personalAuth = {
  ...authorization,
  organization: null,
  authorization_duration: null,
  authorization_duration_continuity: "unverified_legacy_personal",
};
const personalInput = {
  ...input,
  host: personalHost,
  current: personalHost,
  pairing: { ...pairing, authorization: personalAuth },
  response: { ...response, rawHeaders: [header, personal] },
};
const check = (change: Partial<ExchangeInput>) =>
  matchesNativeChatExchange({ ...input, ...change });
const withHost = (change: Partial<ExchangeInput["host"]>) => {
  const request = { ...host, ...change };
  return check({ host: request, current: request });
};

// Deliberately recalculate a matching header even for invalid inputs. A mismatched
// digest would mask a missing check on the hosted ID or the time bounds.
const reconfirm = (change: Partial<ExchangeInput>) => {
  const request = { ...input, ...change };
  const { installationId: t, pairing: p, response: r } = request;
  const a = authorization;
  const fields = [
    "lazurio.native-chat.exchange.v2",
    a.pairingAttemptHash,
    host.jkt,
    a.hosting,
    a.origin,
    a.subject,
    a.organization,
    a.grant,
    a.authorization_duration_continuity,
    a.authorization_duration,
    p.expiresAtMs,
    p.leaseExpiresAtMs,
    p.sessionExpiresAtMs,
    digest("ABCD2345EFGH"),
    digest("fixture-token"),
    r.expiresIn,
    t,
  ];
  const rawHeaders = [header, "v2." + digest(JSON.stringify(fields))];
  return matchesNativeChatExchange({ ...request, response: { ...r, rawHeaders } });
};

describe("native Chat exchange correlation", () => {
  it("matches the two fixed v2 vectors with a distinct directory ID and returns only a boolean", () => {
    assert.strictEqual(check({}), true);
    assert.strictEqual(matchesNativeChatExchange(personalInput), true);
  });

  it("requires one raw confirmation, folding only its name", () => {
    const lower = header.toLowerCase();
    const accepts = (rawHeaders: unknown) => check({ response: { ...response, rawHeaders } });
    assert.strictEqual(accepts(["other", header, lower, proven, "after", "value"]), true);
    for (const fields of [
      undefined,
      null,
      [],
      [header, null],
      [header],
      [header, proven, "odd"],
      [header, proven, lower, proven],
      [lower, old, header, proven],
      [header, proven + ", " + proven],
      [header, old],
      [header, "v2." + old.slice(3)],
      [header, proven + "="],
      [header, proven.toLowerCase()],
      [header, " " + proven],
      [header, proven + " "],
      [header + " ", proven],
      ["other", proven],
    ])
      assert.strictEqual(accepts(fields), false);
  });

  it("rejects other operations, legacy answers, refusals and non-DPoP responses", () => {
    for (const operation of ["ordinary", "refresh", "legacy"] as const) {
      assert.strictEqual(withHost({ operation }), false);
    }
    for (const status of [201, 302, 401, 403, 409, 500]) {
      assert.strictEqual(check({ response: { ...response, status } }), false);
    }
    assert.strictEqual(check({ response: { ...response, tokenType: "Bearer" } }), false);
    assert.strictEqual(check({ pairing: { ...pairing, authorization: undefined } }), false);
    assert.strictEqual(
      check({ pairing: { ...pairing, authorization: { ...authorization, version: 0 } } }),
      false,
    );
  });

  it("rejects each substituted decision field and every missing field before serialization", () => {
    for (const change of [
      { version: 2 },
      { pairingAttemptHash: digest("other-attempt") },
      { hosting: "environment-other" },
      { origin: "https://t3code.other.test.lazurio.io" },
      { subject: otherId },
      { organization: otherId },
      { grant: "service" },
      { authorization_duration_continuity: "unverified_legacy_issuer" },
      { authorization_duration: "v1:" + digest("different") },
    ]) {
      assert.strictEqual(
        check({ pairing: { ...pairing, authorization: { ...authorization, ...change } } }),
        false,
      );
    }
    for (const key of Object.keys(personalAuth)) {
      const partial = Object.fromEntries(
        Object.entries(personalAuth).filter(([name]) => name !== key),
      );
      assert.strictEqual(
        matchesNativeChatExchange({
          ...personalInput,
          pairing: { ...pairing, authorization: partial },
        }),
        false,
      );
    }
    for (const key of ["authorization_duration", "organization"]) {
      assert.strictEqual(
        matchesNativeChatExchange({
          ...personalInput,
          pairing: { ...pairing, authorization: { ...personalAuth, [key]: undefined } },
        }),
        false,
      );
    }
    assert.strictEqual(check({ response: personalInput.response }), false);
    assert.strictEqual(matchesNativeChatExchange({ ...personalInput, response }), false);
  });

  it("requires the independent host binding even with a matching response digest", () => {
    for (const change of [
      { pairingAttemptHash: digest("exchange-jti") },
      { jkt: digest("other-key") },
      { origin: "https://t3code.other.test.lazurio.io" },
      { subject: otherId },
      { organization: otherId },
      { grant: "service" },
    ] as const)
      assert.strictEqual(withHost(change), false);
    assert.strictEqual(
      check({ pairing: { ...pairing, credential: Redacted.make("other-code") } }),
      false,
    );
    assert.strictEqual(
      check({ response: { ...response, accessToken: Redacted.make("other-token") } }),
      false,
    );
    assert.strictEqual(check({ response: { ...response, expiresIn: 229 } }), false);
    for (const key of ["expiresAtMs", "leaseExpiresAtMs", "sessionExpiresAtMs"] as const) {
      assert.strictEqual(check({ pairing: { ...pairing, [key]: pairing[key] - 1 } }), false);
    }
  });

  it("does not accept a replacement installation at the same origin or substitute the directory ID", () => {
    for (const id of [
      otherId,
      "",
      " " + installationId,
      installationId + ".",
      "A",
      "a".repeat(64),
    ]) {
      assert.strictEqual(check({ installationId: id }), false);
    }
    for (const id of ["", "A", "two.labels", "-x", "x-", "a".repeat(64), "a ", "é"]) {
      assert.strictEqual(reconfirm({ installationId: id }), false);
    }
    assert.strictEqual(reconfirm({ installationId: "a" }), true);
    assert.strictEqual(reconfirm({ installationId: "a".repeat(63) }), true);
    assert.strictEqual(
      withHost({ previous: { installationId: otherId, sessionExpiresAtMs: start + 100 } }),
      false,
    );
  });

  it("drops late results across sign-out, target return and a new attempt on the same account", () => {
    assert.strictEqual(check({ current: undefined }), false);
    for (const current of [
      { ...host, authSessionId: "next" },
      { ...host, environmentId: installationId },
      { ...host },
    ]) {
      assert.strictEqual(check({ current }), false);
    }
  });

  it("tests C at request start, then limits use by the original L, S and start plus E", () => {
    assert.strictEqual(withHost({ startedAtMs: start + 2 }), false);
    assert.strictEqual(check({ nowMs: pairing.expiresAtMs }), true);
    assert.strictEqual(check({ nowMs: start + 229_999 }), true);
    assert.strictEqual(check({ nowMs: start + 230_000 }), false);
    for (const [offset, nowMs, expected] of [
      [59_999, pairing.leaseExpiresAtMs - 1, true],
      [59_999, pairing.leaseExpiresAtMs, false],
      [60_000, pairing.expiresAtMs + 1, false],
    ] as const) {
      const request = { ...host, startedAtMs: start + offset };
      assert.strictEqual(check({ host: request, current: request, nowMs }), expected);
    }
    const renewal = { ...host, previous: { installationId, sessionExpiresAtMs: start + 2 } };
    assert.strictEqual(check({ host: renewal, current: renewal }), true);
    assert.strictEqual(check({ host: renewal, current: renewal, nowMs: start + 2 }), false);
  });

  it("requires C ≤ L ≤ S even when the response repeats the same bad bounds", () => {
    assert.strictEqual(
      reconfirm({ pairing: { ...pairing, expiresAtMs: pairing.leaseExpiresAtMs + 1 } }),
      false,
    );
    assert.strictEqual(
      reconfirm({ pairing: { ...pairing, sessionExpiresAtMs: pairing.leaseExpiresAtMs - 1 } }),
      false,
    );
    const equal = {
      ...pairing,
      expiresAtMs: start + 10,
      leaseExpiresAtMs: start + 10,
      sessionExpiresAtMs: start + 10,
    };
    assert.strictEqual(reconfirm({ pairing: equal, nowMs: start + 9 }), true);
    assert.strictEqual(reconfirm({ pairing: equal, nowMs: start + 10 }), false);
  });

  it("refuses wiped material without emitting a diagnostic", () => {
    const credential = Redacted.make("ABCD2345EFGH");
    const accessToken = Redacted.make("fixture-token");
    Redacted.wipeUnsafe(credential);
    Redacted.wipeUnsafe(accessToken);
    assert.strictEqual(check({ pairing: { ...pairing, credential } }), false);
    assert.strictEqual(check({ response: { ...response, accessToken } }), false);
  });

  it("refuses unsafe or fractional numbers even with a recomputed header", () => {
    for (const bad of [0, -1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.strictEqual(reconfirm({ response: { ...response, expiresIn: bad } }), false);
      assert.strictEqual(reconfirm({ pairing: { ...pairing, expiresAtMs: bad } }), false);
      assert.strictEqual(check({ nowMs: bad }), false);
    }
  });
});
