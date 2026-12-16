import { assert, describe, it } from "@effect/vitest";

import { personalChatCandidate, type CandidateInput } from "./PersonalChatCandidate.ts";
import { personalChatReads } from "./PersonalChatReads.ts";

const current = { session: Symbol(), attempt: Symbol() };
const reply = (body: unknown) => ({
  started: current,
  requested: true,
  status: 200,
  redirected: false,
  body,
});
const baseHost = "example-owner.lazurio.io";
const pairingOrigin = "https://t3code.example-owner.lazurio.io";
const tailnet = "example-shared";
const id = "bbbb2222-2222-4222-8222-222222222222";
const target = { id, origin: pairingOrigin, source: "direct" } as const;
const route = { id, baseHost, pairingOrigin };
const owner = {
  ...route,
  source: "personal-owner",
  network: tailnet,
  kind: "personal",
  apps: ["launchpad", "t3code"],
  state: "active",
};
const valid = (environment: unknown) => ({ record: "valid", environment });
const directory = {
  schema: "lazurio.environment-directory.v1",
  legacyPersonal: "v1",
  environments: [],
  personal: [valid(owner)],
};
const member = { id: "11111111-1111-4111-8111-111111111111" };
const zone = "example-org-a.lazurio.io";
const network = {
  tailnet,
  controlUrl: "https://headscale.example-shared.lazurio.io",
  organizations: [member],
  domains: [zone, baseHost],
  legacyPersonalRoutes: [route],
};
const networks = {
  schema: "lazurio.network-directory.v1",
  legacyPersonal: "v1",
  networks: [network],
};
const live = {
  tailnet,
  controlUrl: network.controlUrl,
  state: "running",
  source: "explicit",
  domains: [zone, "example-org-b.lazurio.io", baseHost],
} as const;
const read = (e: unknown = directory, n: unknown = networks) =>
  personalChatReads(reply(e), reply(n));
const decide = (pair = read(), context: CandidateInput["current"] = current) =>
  personalChatCandidate({ current: context, target, running: [live], ...pair });
const candidate = "candidate-for-owner-verification";

describe("personal Chat directory responses", () => {
  it("binds two explicitly requested direct replies to the running route for owner verification", () => {
    assert.strictEqual(decide(), candidate);
  });
  it("keeps a single matching Organization zone distinct from a confirmed personal suffix", () => {
    assert.strictEqual(
      decide(
        read(directory, { ...networks, networks: [{ ...withoutRoutes, domains: [baseHost] }] }),
      ),
      "unconfirmed-route",
    );
  });
  it("preserves complete absence on the network side even when the catalog fails", () => {
    const pair = personalChatReads(
      { ...reply(null), status: 503 },
      reply({ ...networks, networks: [] }),
    );
    assert.deepStrictEqual(pair.networks, { ...current, status: "negotiated", value: [] });
    assert.strictEqual(decide(pair), "incomplete-read");
  });
});

const withoutRoutes = { tailnet, controlUrl: network.controlUrl, organizations: [member] };
const withNetworks = (...entries: readonly unknown[]) => ({ ...networks, networks: entries });
const withPersonal = (...rows: readonly unknown[]) => ({ ...directory, personal: rows });
const other = { tailnet: "test-other", controlUrl: "https://headscale.test-other.lazurio.io" };
const second = {
  id: "cccc3333-3333-4333-8333-333333333333",
  baseHost: "other-owner.lazurio.io",
  pairingOrigin: "https://t3code.other-owner.lazurio.io",
};
const twoOwners = withPersonal(valid(owner), valid({ ...owner, ...second }));
const twoRoutes = {
  ...network,
  domains: [zone, baseHost, second.baseHost],
  legacyPersonalRoutes: [route, second],
};
const regular = {
  id: second.id,
  kind: "work",
  baseHost: "work.example-org-a.lazurio.io",
  apps: ["t3code"],
  state: "active",
};
const assignment = { ...valid(regular), organizationId: member.id };
const v1E = {
  schema: directory.schema,
  environments: [assignment],
  personal: [{ record: "invalid", environment: { id } }],
};
const v1N = { schema: networks.schema, networks: [{ ...withoutRoutes, domains: [zone] }] };

describe("freshness and negotiation", () => {
  it("keeps ordinary replies and mixed versions out in either order", () => {
    for (const pair of [read(v1E, v1N), read(v1E, networks), read(directory, v1N)]) {
      assert.strictEqual(decide(pair), "incomplete-read");
    }
    assert.deepStrictEqual(read(v1E, v1N), {
      directory: { status: "v1" },
      networks: { status: "v1" },
    });
    assert.strictEqual(read(directory, v1N).networks.status, "v1");
    assert.strictEqual(read(v1E, networks).directory.status, "v1");
  });
  it("requires a request and exact acknowledgment on each side, even for nested fields alone", () => {
    for (const body of [
      directory,
      { schema: directory.schema, personal: directory.personal, environments: [] },
    ]) {
      assert.strictEqual(
        personalChatReads({ ...reply(body), requested: false }, reply(networks)).directory.status,
        "unsolicited",
      );
    }
    for (const body of [networks, { schema: networks.schema, networks: [network] }]) {
      assert.strictEqual(
        personalChatReads(reply(directory), { ...reply(body), requested: false }).networks.status,
        "unsolicited",
      );
    }
    for (const legacyPersonal of ["v2", " v1", "V1", null, true]) {
      assert.strictEqual(read({ ...directory, legacyPersonal }).directory.status, "failed");
      assert.strictEqual(
        read(directory, { ...networks, legacyPersonal }).networks.status,
        "failed",
      );
    }
    assert.strictEqual(read({ ...v1E, personal: directory.personal }).directory.status, "failed");
    assert.strictEqual(read(directory, { ...v1N, networks: [network] }).networks.status, "failed");
  });
  it("does not mistake failure, pending, or a redirect for complete empty replies", () => {
    const empty = read(
      { schema: directory.schema, legacyPersonal: "v1", environments: [] },
      withNetworks(),
    );
    assert.deepStrictEqual(empty.directory, {
      ...current,
      status: "negotiated",
      value: { environments: [], personal: [] },
    });
    assert.deepStrictEqual(empty.networks, { ...current, status: "negotiated", value: [] });
    for (const status of [204, 400, 401, 403, 404, 503, "failed", "pending"] as const) {
      const result = personalChatReads(
        { ...reply(directory), status },
        { ...reply(networks), status },
      );
      const expected = status === "pending" ? "pending" : "failed";
      assert.strictEqual(result.networks.status, expected);
      assert.strictEqual(result.directory.status, expected);
      assert.strictEqual(decide(result), "incomplete-read");
    }
    for (const change of [{ status: 302 }, { redirected: true }]) {
      const result = personalChatReads(
        { ...reply(directory), ...change },
        { ...reply(networks), ...change },
      );
      assert.strictEqual(result.networks.status, "redirect");
      assert.strictEqual(result.directory.status, "redirect");
    }
    assert.strictEqual(read(null, null).networks.status, "failed");
    assert.strictEqual(read(null, null).directory.status, "failed");
  });
  it("keeps the original identities on either reply across sign-out and supersession", () => {
    for (const started of [
      { ...current, session: Symbol() },
      { ...current, attempt: Symbol() },
    ]) {
      const e = { ...reply(directory), started },
        n = { ...reply(networks), started };
      for (const pair of [
        personalChatReads(e, reply(networks)),
        personalChatReads(reply(directory), n),
        personalChatReads(e, n),
      ]) {
        assert.strictEqual(decide(pair), "stale-read");
      }
    }
    assert.strictEqual(
      personalChatCandidate({ ...read(), current: undefined, target, running: [live] }),
      "incomplete-read",
    );
    for (const changes of [
      { id: second.id },
      { origin: second.pairingOrigin },
      { source: "redirect" as const },
    ]) {
      assert.notStrictEqual(
        personalChatCandidate({
          ...read(),
          current,
          target: { ...target, ...changes },
          running: [live],
        }),
        candidate,
      );
    }
  });
  it("tracks 2 to 1 to 0 and return despite a surviving route and rejects a prior answer", () => {
    const two = { ...network, organizations: [member, { id: second.id }], domains: live.domains };
    let previous = read();
    for (const [n, answer] of [
      [withNetworks(two), candidate],
      [networks, candidate],
      [withNetworks(), "unconfirmed-route"],
      [networks, candidate],
    ] as const) {
      const started = { ...current, attempt: Symbol() };
      const next = personalChatReads({ ...reply(directory), started }, { ...reply(n), started });
      assert.strictEqual(decide(next, started), answer);
      assert.strictEqual(decide({ ...next, networks: previous.networks }, started), "stale-read");
      previous = next;
    }
  });
});

describe("provenance before projection", () => {
  it("keeps native personal records display-only and assignments separate", () => {
    const pair = read({
      ...directory,
      environments: [assignment],
      personal: [
        valid(owner),
        valid({
          ...regular,
          id: member.id,
          kind: "personal",
          baseHost: "test.personal.lazurio.io",
        }),
      ],
    });
    assert.strictEqual(decide(pair), candidate);
    assert.strictEqual(pair.directory.status, "negotiated");
    if (pair.directory.status === "negotiated") {
      assert.include(pair.directory.value.environments[0], { source: "assignment" });
      assert.include(pair.directory.value.personal[1], { source: "display-only" });
    }
  });
  it("checks inactive and non-Chat rows without synthesizing origins", () => {
    const { pairingOrigin: origin, ...rest } = owner;
    for (const change of [{ state: "prepared" }, { state: "retired" }, { apps: ["launchpad"] }]) {
      const pair = read(withPersonal(valid({ ...rest, ...change })), withNetworks());
      assert.strictEqual(pair.directory.status, "negotiated");
      assert.strictEqual(decide(pair), "unconfirmed-target");
      assert.strictEqual(
        read(withPersonal(valid({ ...rest, ...change, pairingOrigin: origin }))).directory.status,
        "failed",
      );
    }
    assert.strictEqual(read(withPersonal(valid(rest))).directory.status, "failed");
  });
  it("rejects swapped, misplaced and malformed ownership facts", () => {
    for (const change of [
      { network: "example-other" },
      { network: "bad-" },
      { kind: "work" },
      { source: "assignment" },
      { pairingOrigin: pairingOrigin + "/" },
      { id: second.id },
      { baseHost: "personal.lazurio.io", pairingOrigin: "https://t3code.personal.lazurio.io" },
      { apps: ["t3code", "launchpad"] },
      { apps: ["t3code", "t3code"] },
      { extra: true },
    ]) {
      assert.notStrictEqual(decide(read(withPersonal(valid({ ...owner, ...change })))), candidate);
    }
    assert.strictEqual(
      read({
        ...directory,
        environments: [{ ...valid(owner), organizationId: member.id }],
        personal: [valid(regular)],
      }).directory.status,
      "failed",
    );
    assert.strictEqual(read({ ...directory, networks: [] }).directory.status, "failed");
    assert.strictEqual(
      read(directory, { ...networks, personalNetworks: [network] }).networks.status,
      "failed",
    );
  });
  it("counts duplicate IDs before filtering either collection", () => {
    for (const duplicate of [
      valid(owner),
      valid({ ...owner, state: "retired" }),
      { record: "invalid", environment: { id } },
    ]) {
      assert.notStrictEqual(decide(read(withPersonal(valid(owner), duplicate))), candidate);
    }
    for (const duplicate of [
      valid({ ...regular, id }),
      { record: "invalid", environment: { id } },
    ]) {
      assert.notStrictEqual(
        decide(read({ ...directory, environments: [{ ...duplicate, organizationId: member.id }] })),
        candidate,
      );
    }
  });
  it("distinguishes missing and empty zones from null on the selected network", () => {
    for (const n of [withoutRoutes, { ...withoutRoutes, domains: [] }]) {
      assert.strictEqual(decide(read(directory, withNetworks(n))), "unconfirmed-route");
      assert.strictEqual(
        read(directory, withNetworks({ ...n, legacyPersonalRoutes: [route] })).networks.status,
        "failed",
      );
    }
    const bad = read(directory, withNetworks({ ...withoutRoutes, domains: null }));
    assert.strictEqual(bad.networks.status, "failed");
    assert.strictEqual(decide(bad), "incomplete-read");
  });
  it("checks the entire route list including an unrelated second route", () => {
    assert.strictEqual(decide(read(twoOwners, withNetworks(twoRoutes))), candidate);
    assert.notStrictEqual(decide(read(directory, withNetworks(twoRoutes))), candidate);
    for (const bad of [
      route,
      { ...second, id },
      { ...second, baseHost },
      { ...second, pairingOrigin },
      { ...second, id: member.id },
      { ...second, extra: true },
    ]) {
      assert.notStrictEqual(
        decide(read(twoOwners, withNetworks({ ...twoRoutes, legacyPersonalRoutes: [route, bad] }))),
        candidate,
      );
    }
    for (const bad of [[], [second, route], [route, second, second]]) {
      assert.strictEqual(
        read(twoOwners, withNetworks({ ...twoRoutes, legacyPersonalRoutes: bad })).networks.status,
        "failed",
      );
    }
    assert.notStrictEqual(
      decide(
        read(
          twoOwners,
          withNetworks({
            ...twoRoutes,
            legacyPersonalRoutes: [
              { ...route, id: second.id },
              { ...second, id },
            ],
          }),
        ),
      ),
      candidate,
    );
  });
  it("rejects duplicate or overlapping routes across both network collections and fallbacks", () => {
    for (const extra of [
      { ...other, domains: [baseHost] },
      { ...other, domains: ["sub." + baseHost] },
      { tailnet: "example-owner", controlUrl: "https://headscale.example-owner.lazurio.io" },
      { ...other, controlUrl: network.controlUrl },
      { ...other, tailnet },
    ]) {
      assert.notStrictEqual(
        decide(read(directory, { ...networks, personalNetworks: [extra] })),
        candidate,
      );
      assert.notStrictEqual(
        decide(read(directory, withNetworks(network, { ...extra, organizations: [member] }))),
        candidate,
      );
    }
    assert.notStrictEqual(decide(read(directory, withNetworks(network, network))), candidate);
    assert.notStrictEqual(
      decide(read(directory, withNetworks(network, { ...network, ...other }))),
      candidate,
    );
    const own = {
      ...network,
      tailnet: "example-owner",
      controlUrl: "https://headscale.example-owner.lazurio.io",
    };
    const pair = read(withPersonal(valid({ ...owner, network: own.tailnet })), withNetworks(own));
    assert.notStrictEqual(
      personalChatCandidate({ ...pair, current, target, running: [{ ...live, ...own }] }),
      candidate,
    );
  });
  it("requires the actual explicit running route, even when the response is valid", () => {
    for (const running of [
      [],
      [{ ...live, source: "fallback" as const }],
      [{ ...live, state: "unavailable" as const }],
      [{ ...live, ...other }],
      [live, { ...live, ...other }],
    ]) {
      assert.strictEqual(
        personalChatCandidate({ ...read(), current, target, running }),
        "not-running",
      );
    }
  });
  it("isolates unrelated networks without membership and enforces the 8 plus 2 limit", () => {
    assert.strictEqual(
      decide(read(directory, withNetworks(network, { ...other, organizations: [] }))),
      candidate,
    );
    const organizations = Array.from({ length: 8 }, (_, i) => ({
      id: "00000000-0000-4000-8000-00000000000" + String(i),
    }));
    const domains = [
      ...organizations.map((_, i) => "a" + String(i) + ".lazurio.io"),
      baseHost,
      second.baseHost,
    ];
    const full = { ...twoRoutes, organizations, domains };
    assert.strictEqual(decide(read(twoOwners, withNetworks(full))), candidate);
    for (const change of [
      { organizations: [] },
      { organizations: [...organizations, member] },
      { organizations: [member, member] },
      { domains: [...domains, second.baseHost] },
      { domains: domains.slice(1) },
      { domains: domains.toReversed() },
      { controlUrl: "https://headscale.example-other.lazurio.io" },
    ]) {
      assert.notStrictEqual(
        decide(read(twoOwners, withNetworks({ ...full, ...change }))),
        candidate,
      );
    }
  });
});

describe("incomplete responses", () => {
  it("flags unsolicited fields even if a partial extension cannot be decoded", () => {
    const personal = valid({ ...regular, baseHost: "test.personal.lazurio.io", pairingOrigin });
    const pair = personalChatReads(
      { ...reply({ ...v1E, personal: [personal] }), requested: false },
      {
        ...reply(withNetworks({ ...withoutRoutes, legacyPersonalRoutes: [route] })),
        requested: false,
      },
    );
    assert.deepStrictEqual(pair, {
      directory: { status: "unsolicited" },
      networks: { status: "unsolicited" },
    });
  });
  it("does not lose an independent route solely because membership elsewhere fell to zero", () => {
    const removed = { ...other, organizations: [], domains: ["test-zone.lazurio.io"] };
    assert.strictEqual(decide(read(directory, withNetworks(removed, network))), candidate);
  });
  it("requires the second route to have a unique record even across both arrays", () => {
    const invalid = {
      record: "invalid",
      environment: { id: second.id },
      organizationId: member.id,
    };
    const pair = read({ ...twoOwners, environments: [invalid] }, withNetworks(twoRoutes));
    assert.strictEqual(decide(pair), "incomplete-read");
  });
  it("retains a failed network response separately from a confirmed empty one after a catalog outage", () => {
    for (const body of [
      null,
      { schema: networks.schema },
      { ...withNetworks(), legacyPersonal: "v2" },
    ]) {
      assert.strictEqual(read(null, body).networks.status, "failed");
    }
    const stale = { ...current, attempt: Symbol() };
    assert.deepStrictEqual(
      personalChatReads(reply(null), { ...reply(withNetworks()), started: stale }).networks,
      { ...stale, status: "negotiated", value: [] },
    );
  });
});
