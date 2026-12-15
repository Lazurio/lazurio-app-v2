import { assert, describe, it } from "@effect/vitest";

import { classifyDirectory } from "./AppEnvironmentDirectory.ts";
import { personalChatCandidate, type CandidateInput } from "./PersonalChatCandidate.ts";

const current = { session: Symbol(), attempt: Symbol() };
const member = { source: "membership", id: "10000000-0000-4000-8000-000000000001" } as const;
const second = { ...member, id: "20000000-0000-4000-8000-000000000002" };

const fixture = (label: string, id: string, organizationId: string, tailnet = `test-${label}`) => {
  const baseHost = `zz-fixture-${label}.lazurio.io`;
  const origin = `https://t3code.${baseHost}`;
  const controlUrl = `https://headscale.${tailnet}.lazurio.io`;
  const row = {
    record: "valid",
    source: "personal-owner",
    kind: "personal",
    id,
    baseHost,
    origin,
    tailnet,
    apps: ["t3code"],
    state: "active",
  } as const;
  const zone = { source: "organization", suffix: `test-zone-${label}.lazurio.io` } as const;
  const route = { source: "personal-owner", suffix: baseHost, id, origin } as const;
  const network = {
    source: "organization",
    tailnet,
    controlUrl,
    memberships: [{ ...member, id: organizationId }],
    domains: [zone, route],
  } as const;
  const running = {
    tailnet,
    controlUrl,
    state: "running",
    source: "explicit",
    domains: [zone.suffix, baseHost],
  } as const;
  const target = { id, origin, source: "direct" } as const;
  return { row, target, network, running, zone, route };
};
const x = fixture("x", "30000000-0000-4000-8000-000000000003", member.id);
const y = fixture("y", "40000000-0000-4000-8000-000000000004", second.id);
const { row, target, network, running, zone, route } = x;
const pair = (context = current) =>
  ({
    current: context,
    target,
    directory: { status: "negotiated", ...context, value: { environments: [], personal: [row] } },
    networks: { status: "negotiated", ...context, value: [network] },
    running: [running],
  }) as const satisfies CandidateInput;
const input = pair();
const check = (changes: Partial<CandidateInput>) => personalChatCandidate({ ...input, ...changes });
const candidate = "candidate-for-owner-verification";

describe("personal Chat candidate", () => {
  it("only identifies a candidate for fresh owner verification", () => {
    assert.strictEqual(check({}), candidate);
  });

  it("refuses even a unique matching suffix if it came from an Organization zone", () => {
    const ordinary = { ...zone, suffix: row.baseHost };
    assert.strictEqual(
      check({
        networks: { ...input.networks, value: [{ ...network, domains: [zone, ordinary] }] },
      }),
      "unconfirmed-route",
    );
  });

  it("keeps v1 display-only and rejects extra origin data in v1", () => {
    const environment = {
      id: row.id,
      baseHost: "zz-fixture-x.personal.lazurio.io",
      apps: row.apps,
      state: row.state,
    };
    const read = (view: unknown) =>
      classifyDirectory(200, {
        schema: "lazurio.environment-directory.v1",
        environments: [],
        personal: [{ record: "valid", environment: view }],
      });
    assert.deepStrictEqual(read(environment), { status: "read", rows: ["display-only"] });
    assert.deepStrictEqual(read({ ...environment, pairingOrigin: row.origin }), {
      status: "malformed",
    });
  });

  it.each(["v1", "unsolicited", "pending", "failed", "redirect"] as const)(
    "requires both negotiated responses when one is %s",
    (status) => {
      assert.strictEqual(check({ directory: { status } }), "incomplete-read");
      assert.strictEqual(check({ networks: { status } }), "incomplete-read");
    },
  );

  it("discards either delayed result and even a matching old pair", () => {
    assert.strictEqual(check({ current: undefined }), "incomplete-read");
    for (const old of [
      pair({ ...current, session: Symbol() }),
      pair({ ...current, attempt: Symbol() }),
    ]) {
      assert.strictEqual(check({ directory: old.directory }), "stale-read");
      assert.strictEqual(check({ networks: old.networks }), "stale-read");
      assert.strictEqual(check({ directory: old.directory, networks: old.networks }), "stale-read");
    }
  });

  type Rows = Extract<CandidateInput["directory"], { status: "negotiated" }>["value"];
  const fromRows = (personal: Rows["personal"], environments: Rows["environments"] = []) =>
    check({ directory: { ...input.directory, value: { personal, environments } } });

  it("counts competing IDs in either collection before filtering, including invalid rows", () => {
    const invalid = { record: "invalid", id: row.id } as const;
    for (const other of [invalid, row, { ...row, state: "retired" } as const]) {
      assert.strictEqual(fromRows([row, other]), "ambiguous-id");
      assert.strictEqual(fromRows([row], [other]), "ambiguous-id");
      assert.strictEqual(fromRows([], [row, other]), "ambiguous-id");
    }
    assert.strictEqual(fromRows([{ record: "invalid" }, { record: "absent" }]), "ambiguous-id");
    assert.strictEqual(fromRows([invalid]), "unconfirmed-target");
    assert.strictEqual(fromRows([row, { record: "invalid" }, { record: "absent" }]), candidate);
    const missing = { ...row, id: "" };
    assert.strictEqual(
      check({
        target: { ...target, id: "" },
        directory: { ...input.directory, value: { environments: [], personal: [missing] } },
      }),
      "ambiguous-id",
    );
    assert.strictEqual(fromRows([], [row]), "unconfirmed-target");
    assert.strictEqual(fromRows([{ ...row, id: "" }]), "ambiguous-id");
    assert.strictEqual(check({ target: { ...target, id: y.row.id } }), "ambiguous-id");
  });

  it("refuses other provenance, missing facts, inactive records and other targets", () => {
    for (const change of [
      { source: "assignment" },
      { source: "display-only" },
      { kind: "work" },
      { state: "prepared" },
      { state: "retired" },
      { apps: ["launchpad"] },
      { origin: y.row.origin },
      { tailnet: "" },
    ] as const) {
      assert.strictEqual(fromRows([{ ...row, ...change }]), "unconfirmed-target");
    }
    const { kind, origin, tailnet, ...partial } = row;
    for (const incomplete of [
      { ...partial, kind, tailnet },
      { ...partial, origin, tailnet },
      { ...partial, kind, origin },
    ]) {
      assert.strictEqual(fromRows([incomplete]), "unconfirmed-target");
    }
    assert.strictEqual(fromRows([row, { ...y.row, origin }]), "unconfirmed-target");
    assert.strictEqual(
      fromRows([row], [{ ...y.row, baseHost: row.baseHost }]),
      "unconfirmed-target",
    );
    assert.strictEqual(check({ target: { ...target, source: "redirect" } }), "unconfirmed-target");
    assert.strictEqual(check({ target: y.target }), "ambiguous-id");
    assert.strictEqual(
      check({ target: { ...target, origin: y.row.origin } }),
      "unconfirmed-target",
    );
  });

  it("requires the exact explicitly supplied HTTPS Chat origin even if both reads agree", () => {
    for (const [baseHost, origin] of [
      [row.baseHost, `http://t3code.${row.baseHost}`],
      [row.baseHost, `https://other.${row.baseHost}`],
      [row.baseHost, row.origin + "/"],
      [row.baseHost, row.origin + ":443"],
      [row.baseHost, row.origin + "?x"],
      ["personal.lazurio.io", "https://t3code.personal.lazurio.io"],
      ["zz-fixture-x.personal.lazurio.io", "https://t3code.zz-fixture-x.personal.lazurio.io"],
    ] as const) {
      assert.strictEqual(
        check({
          target: { ...target, origin },
          directory: {
            ...input.directory,
            value: { environments: [], personal: [{ ...row, baseHost, origin }] },
          },
          networks: {
            ...input.networks,
            value: [{ ...network, domains: [zone, { ...route, origin, suffix: baseHost }] }],
          },
        }),
        "unconfirmed-target",
      );
    }
  });

  type Networks = Extract<CandidateInput["networks"], { status: "negotiated" }>["value"];
  const fromNetworks = (...value: Networks) => check({ networks: { ...input.networks, value } });

  it("requires a complete Organization network and a binding to the same ID and origin", () => {
    const { domains, ...missing } = network;
    assert.strictEqual(fromNetworks(), "unconfirmed-route");
    assert.strictEqual(fromNetworks(network, network), "unconfirmed-route");
    assert.strictEqual(fromNetworks(missing), "unconfirmed-route");
    for (const change of [
      { source: "personal" },
      { tailnet: y.network.tailnet },
      { controlUrl: "" },
      { domains: null },
      { domains: [] },
      { domains: [route] },
      { domains: [zone] },
      { domains: [zone, { ...route, id: "" }] },
      { domains: [zone, { ...route, id: y.row.id }] },
      { domains: [zone, { ...route, origin: y.row.origin }] },
      { domains: [zone, { ...route, suffix: y.row.baseHost }] },
      { domains: [zone, { ...route, source: "other" }] },
    ] as const) {
      assert.strictEqual(fromNetworks({ ...network, ...change }), "unconfirmed-route");
    }
    assert.strictEqual(
      fromNetworks({ ...network, domains: [zone] }, { ...y.network, domains }),
      "unconfirmed-route",
    );
    assert.strictEqual(
      fromNetworks({ ...network, domains: [zone] }, y.network),
      "unconfirmed-route",
    );
  });

  it("rejects collisions in either order, including fallback labels and other networks", () => {
    for (const suffix of [
      row.baseHost,
      "." + row.baseHost.toUpperCase() + ".",
      "lazurio.io",
      "sub." + row.baseHost,
    ]) {
      const collision = { ...zone, suffix };
      const other = { ...y.network, domains: [collision] };
      assert.strictEqual(fromNetworks(network, other), "unconfirmed-route");
      assert.strictEqual(fromNetworks(other, network), "unconfirmed-route");
      assert.strictEqual(
        fromNetworks({ ...network, domains: [...network.domains, collision] }),
        "unconfirmed-route",
      );
    }
    assert.strictEqual(
      fromNetworks(network, { ...y.network, tailnet: "zz-fixture-x", source: "personal" }),
      "unconfirmed-route",
    );
    assert.strictEqual(
      fromNetworks(network, { ...y.network, controlUrl: `https://headscale.${row.baseHost}` }),
      "unconfirmed-route",
    );
    assert.strictEqual(
      fromNetworks(network, { ...y.network, domains: [{ ...y.route, id: row.id }] }),
      "unconfirmed-route",
    );
    assert.strictEqual(
      fromNetworks(network, { ...y.network, domains: [{ ...y.route, origin: row.origin }] }),
      "unconfirmed-route",
    );
    assert.strictEqual(
      fromNetworks(network, {
        ...y.network,
        domains: [{ ...zone, suffix: "other-" + row.baseHost }],
      }),
      candidate,
    );
  });

  it("needs verified membership on that network, even with a running route", () => {
    for (const memberships of [
      [],
      [{ ...member, source: "unverified" }],
      [{ ...member, id: "" }],
    ] as const) {
      assert.strictEqual(fromNetworks({ ...network, memberships }, y.network), "no-membership");
    }
  });

  it("cannot use stale, stopped, substituted, derived or overlapping running routes", () => {
    for (const routes of [
      [],
      [running, running],
      [y.running],
      [{ ...running, state: "unavailable" }],
      [{ ...running, source: "fallback" }],
      [{ ...running, domains: [zone.suffix] }],
      [{ ...running, domains: [row.baseHost, "bad.invalid"] }],
      [{ ...running, controlUrl: y.running.controlUrl }],
      [{ ...running, tailnet: y.running.tailnet }],
      [running, { ...y.running, domains: [row.baseHost] }],
      [{ ...y.running, domains: ["t3code." + row.baseHost] }, running],
      [{ ...running, domains: [row.baseHost, row.baseHost] }],
    ] as const)
      assert.strictEqual(check({ running: routes }), "not-running");
  });

  const another = { ...member, id: "50000000-0000-4000-8000-000000000005" };
  const extraZone = { ...zone, suffix: "test-zone-x2.lazurio.io" };
  const shared = { ...network, memberships: [member, another], domains: [zone, extraZone, route] };
  const stillRunning = { ...running, domains: [zone.suffix, extraZone.suffix, row.baseHost] };
  const both = (
    selected: Networks[number],
    live: CandidateInput["running"][number] = stillRunning,
  ) => {
    const fresh = pair({ ...current, attempt: Symbol() });
    return {
      ...fresh,
      directory: { ...fresh.directory, value: { environments: [], personal: [row, y.row] } },
      networks: { ...fresh.networks, value: [selected, y.network] },
      running: [live, y.running],
    };
  };

  it.each([
    ["missing zone", { ...shared, domains: [zone, route] }, "unconfirmed-route"],
    ["repeated zone", { ...shared, domains: [zone, zone, route] }, "unconfirmed-route"],
    ["extra zone", { ...network, domains: shared.domains }, "unconfirmed-route"],
    [
      "invalid zone",
      { ...shared, domains: [zone, { ...extraZone, suffix: "bad.invalid" }, route] },
      "unconfirmed-route",
    ],
    ["repeated membership", { ...shared, memberships: [member, member] }, "no-membership"],
    [
      "unverified membership",
      { ...shared, memberships: [member, { ...another, source: "unverified" }] },
      "no-membership",
    ],
    [
      "missing membership ID",
      { ...shared, memberships: [member, { ...another, id: "" }] },
      "no-membership",
    ],
  ] as const)("refuses X (%s) without losing Y", (_, selected, reason) => {
    const state = both(selected);
    assert.strictEqual(personalChatCandidate({ ...state, target: y.target }), candidate);
    assert.strictEqual(personalChatCandidate(state), reason);
  });

  it.each([
    [1, 2, candidate],
    [8, 2, candidate],
    [9, 2, "no-membership"],
    [8, 3, "unconfirmed-route"],
    [1, 3, "unconfirmed-route"],
    [1, 10, "unconfirmed-route"],
  ] as const)(
    "checks the bounds on X alone (Organizations %i, personal suffixes %i)",
    (count, personalCount, expected) => {
      const memberships = Array.from({ length: count }, (_, i) => ({
        ...member,
        id: `60000000-0000-4000-8000-00000000000${i}`,
      }));
      const zones = memberships.map((_, i) => ({ ...zone, suffix: `test-zone-${i}.lazurio.io` }));
      const extras = Array.from({ length: personalCount - 1 }, (_, i) =>
        fixture(`extra-${i}`, `70000000-0000-4000-8000-00000000000${i}`, member.id, row.tailnet),
      );
      const domains = [...zones, route, ...extras.map((extra) => extra.route)];
      const state = both(
        { ...network, memberships, domains },
        {
          ...running,
          domains: domains.map((domain) => domain.suffix),
        },
      );
      const read = {
        ...state,
        directory: {
          ...state.directory,
          value: {
            environments: [],
            personal: [row, y.row, ...extras.map((extra) => extra.row)],
          },
        },
      };
      assert.strictEqual(personalChatCandidate({ ...read, target: y.target }), candidate);
      assert.strictEqual(personalChatCandidate(read), expected);
    },
  );

  it("rejects duplicate or unattributed suffixes on X even when the requested route is unique", () => {
    const extra = fixture("extra", "70000000-0000-4000-8000-000000000000", member.id).route;
    for (const domains of [
      [zone, route, extra, extra],
      [zone, route, { ...extra, suffix: zone.suffix }],
      [zone, route, { source: "other", suffix: extra.suffix }],
    ] as const) {
      const state = both({ ...network, domains });
      assert.strictEqual(personalChatCandidate({ ...state, target: y.target }), candidate);
      assert.strictEqual(personalChatCandidate(state), "unconfirmed-route");
    }
  });

  it.each([
    ["different label", "https://headscale.test-other.lazurio.io"],
    ["foreign HTTP server", "http://control.invalid"],
    ["port", network.controlUrl + ":443"],
    ["path", network.controlUrl + "/other"],
  ] as const)(
    "rejects a matching but invalid control server in both lists (%s)",
    (_, controlUrl) => {
      const state = both({ ...shared, controlUrl }, { ...stillRunning, controlUrl });
      assert.strictEqual(personalChatCandidate({ ...state, target: y.target }), candidate);
      assert.strictEqual(personalChatCandidate(state), "unconfirmed-route");
    },
  );

  it("rejects another network using the selected control server in either list", () => {
    const alias = { tailnet: "test-alias", controlUrl: network.controlUrl };
    const state = both(shared);
    const freshCollision = {
      ...state,
      networks: {
        ...state.networks,
        value: [
          ...state.networks.value,
          { ...alias, source: "personal", memberships: [], domains: [] },
        ],
      },
    } as const;
    const liveCollision = {
      ...state,
      running: [...state.running, { ...running, ...alias, domains: ["test-alias.lazurio.io"] }],
    };
    assert.strictEqual(personalChatCandidate(freshCollision), "unconfirmed-route");
    assert.strictEqual(personalChatCandidate(liveCollision), "not-running");
    for (const input of [freshCollision, liveCollision]) {
      assert.strictEqual(personalChatCandidate({ ...input, target: y.target }), candidate);
    }
  });

  it("keeps Y independent across 2 → 1 → 0 → return with the old routes still running", () => {
    // The second Organization's zone remains in use until restart. Only the
    // fresh list must account for the remaining membership and personal route.
    const two = both(shared);
    const one = both(network);
    const none = both({ ...network, memberships: [] });
    const back = both(network);
    for (const state of [two, one, none, back]) {
      assert.strictEqual(
        personalChatCandidate(state),
        state === none ? "no-membership" : candidate,
      );
      assert.strictEqual(personalChatCandidate({ ...state, target: y.target }), candidate);
    }
    const withdrawn = {
      ...none,
      networks: { ...none.networks, value: [{ ...network, domains: [zone] }, y.network] },
    };
    assert.strictEqual(personalChatCandidate(withdrawn), "unconfirmed-route");
    assert.strictEqual(personalChatCandidate({ ...withdrawn, target: y.target }), candidate);
    const removed = { ...none, networks: { ...none.networks, value: [y.network] } };
    assert.strictEqual(personalChatCandidate(removed), "unconfirmed-route");
    assert.strictEqual(personalChatCandidate({ ...removed, target: y.target }), candidate);
    assert.strictEqual(personalChatCandidate({ ...none, networks: one.networks }), "stale-read");
    assert.strictEqual(personalChatCandidate({ ...back, directory: one.directory }), "stale-read");
    assert.strictEqual(
      personalChatCandidate({ ...back, networks: { status: "failed" } }),
      "incomplete-read",
    );
    assert.strictEqual(
      personalChatCandidate({ ...back, directory: { status: "pending" } }),
      "incomplete-read",
    );
    assert.strictEqual(personalChatCandidate({ ...back, running: [y.running] }), "not-running");
    const conflict = {
      ...back,
      directory: {
        ...back.directory,
        value: {
          environments: [{ record: "invalid", id: row.id }],
          personal: [row, y.row],
        },
      },
    } as const;
    assert.strictEqual(personalChatCandidate(conflict), "ambiguous-id");
    assert.strictEqual(personalChatCandidate({ ...conflict, target: y.target }), candidate);
  });
});
