import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { classifyDirectory } from "./AppEnvironmentDirectory.ts";
import { makeCatalog } from "./NativeChatCatalog.ts";

const organizationId = "10000000-0000-4000-8000-000000000001";
const id = "20000000-0000-4000-8000-000000000002";
const view = { id, baseHost: "one.example.lazurio.io", apps: ["t3code"], state: "active" };
const personal = {
  ...view,
  id: "30000000-0000-4000-8000-000000000003",
  baseHost: "two.personal.lazurio.io",
};
const assigned = { organizationId, record: "valid", environment: view };
const legacy = { record: "valid", environment: personal };
const empty = { schema: "lazurio.environment-directory.v1", environments: [] };
const read = (environments: ReadonlyArray<unknown>, old: ReadonlyArray<unknown> = []) =>
  classifyDirectory(200, { ...empty, environments, ...(old.length ? { personal: old } : {}) });

describe("App Environment directory v1", () => {
  it("keeps a native personal assignment distinct from a legacy display row", () => {
    assert.deepStrictEqual(read([assigned, { ...assigned, environment: personal }]), {
      status: "read",
      rows: ["missing-kind", "missing-kind"],
    });
    assert.deepStrictEqual(read([assigned], [legacy]), {
      status: "read",
      rows: ["missing-kind", "display-only"],
    });
    assert.deepStrictEqual(read([], [legacy]), { status: "read", rows: ["display-only"] });
  });

  it.each(["personal", "work", "team"])(
    "reports only a diagnostic for an assigned active Chat row with kind %s",
    (kind) => {
      const current = { ...assigned, environment: { ...view, kind } };
      assert.deepStrictEqual(read([current]), { status: "read", rows: ["chat-with-kind"] });
      assert.deepStrictEqual(read([current], [legacy]), {
        status: "read",
        rows: ["chat-with-kind", "display-only"],
      });
    },
  );

  it("keeps old and new rows in order and never promotes a legacy personal gateway", () => {
    const native = { ...assigned, environment: { ...personal, kind: "personal" } };
    const gateway = { ...legacy, environment: native.environment };
    assert.deepStrictEqual(read([assigned], [gateway]), {
      status: "read",
      rows: ["missing-kind", "display-only"],
    });
    assert.deepStrictEqual(
      read([
        assigned,
        { organizationId, record: "invalid" },
        native,
        { organizationId, record: "absent" },
      ]),
      { status: "read", rows: ["missing-kind", "invalid", "chat-with-kind", "absent"] },
    );
    const current = {
      ...assigned,
      environment: { ...view, kind: "work", apps: ["launchpad", "t3code"] },
    };
    assert.deepStrictEqual(read([current], [gateway]), {
      status: "read",
      rows: ["chat-with-kind", "display-only"],
    });
    assert.deepStrictEqual(read([], [gateway]), { status: "read", rows: ["display-only"] });
    assert.deepStrictEqual(read([]), { status: "read", rows: [] });
  });

  it("checks duplicate IDs, state and Chat before reporting a supplied kind", () => {
    const current = { ...view, kind: "team" };
    const row = { ...assigned, environment: current };
    assert.deepStrictEqual(read([row], [{ record: "invalid", environment: { id } }]), {
      status: "read",
      rows: ["duplicate", "invalid"],
    });
    assert.deepStrictEqual(read([row, assigned]), {
      status: "read",
      rows: ["duplicate", "duplicate"],
    });
    assert.deepStrictEqual(
      read(
        [{ ...assigned, environment: personal }],
        [{ ...legacy, environment: { ...personal, kind: "personal" } }],
      ),
      { status: "read", rows: ["duplicate", "duplicate"] },
    );
    for (const state of ["prepared", "retired"]) {
      assert.deepStrictEqual(read([{ ...row, environment: { ...current, state } }]), {
        status: "read",
        rows: ["inactive"],
      });
    }
    assert.deepStrictEqual(read([{ ...row, environment: { ...current, apps: ["launchpad"] } }]), {
      status: "read",
      rows: ["no-chat"],
    });
  });

  it("rejects unprojected kinds and extra fields in both lists", () => {
    for (const kind of ["automated", "services", "unknown", "WORK", "", null, 1, undefined]) {
      assert.deepStrictEqual(read([{ ...assigned, environment: { ...view, kind } }]), {
        status: "malformed",
      });
      assert.deepStrictEqual(read([], [{ ...legacy, environment: { ...personal, kind } }]), {
        status: "malformed",
      });
    }
    const current = { ...assigned, environment: { ...view, kind: "work" } };
    for (const body of [
      { ...empty, extra: true },
      { ...empty, environments: [{ ...assigned, kind: "work" }] },
      {
        ...empty,
        environments: [
          current,
          { organizationId, record: "invalid", environment: { id, kind: "work" } },
        ],
      },
      {
        ...empty,
        environments: [{ ...current, environment: { ...current.environment, organizationId } }],
      },
      {
        ...empty,
        personal: [{ ...legacy, environment: { ...personal, kind: "personal", extra: true } }],
      },
    ]) {
      assert.deepStrictEqual(classifyDirectory(200, body), { status: "malformed" });
    }
  });

  it("offers neither Apps nor Chat from a t3code-only response without a kind", () => {
    // Neither the wrapper nor its four-field view is the catalog's trusted input.
    for (const input of [
      [assigned, legacy],
      [view, personal],
    ]) {
      const catalog = makeCatalog(input);
      assert.deepStrictEqual(catalog.listAvailable(), []);
      assert.isFalse(catalog.knowsLaunchpad("https://launchpad.one.example.lazurio.io"));
      for (const key of [id, personal.id]) {
        assert.isTrue(Option.isNone(catalog.resolveTarget(key)));
        assert.isTrue(Option.isNone(catalog.launchpadOf(key)));
      }
    }
  });

  it("distinguishes no assignments from unavailable records and unoffered Chat", () => {
    assert.deepStrictEqual(read([]), { status: "read", rows: [] });
    assert.deepStrictEqual(
      read([
        { organizationId, record: "absent" },
        { organizationId, record: "invalid" },
        { organizationId, record: "invalid", environment: { id: personal.id } },
        { ...assigned, environment: { ...view, apps: ["launchpad"] } },
      ]),
      { status: "read", rows: ["absent", "invalid", "invalid", "no-chat"] },
    );
    assert.deepStrictEqual(
      read([{ organizationId, record: "absent" }, assigned, { organizationId, record: "invalid" }]),
      {
        status: "read",
        rows: ["absent", "missing-kind", "invalid"],
      },
    );
    for (const state of ["prepared", "retired"]) {
      assert.deepStrictEqual(read([{ ...assigned, environment: { ...view, state } }]), {
        status: "read",
        rows: ["inactive"],
      });
    }
  });

  it("counts environment.id before filtering, including id-only rows across lists", () => {
    const invalid = { record: "invalid", environment: { id } };
    assert.deepStrictEqual(read([assigned], [invalid]), {
      status: "read",
      rows: ["duplicate", "invalid"],
    });
    assert.deepStrictEqual(
      read(
        [assigned, { ...assigned, organizationId: "40000000-0000-4000-8000-000000000004" }],
        [legacy],
      ),
      {
        status: "read",
        rows: ["duplicate", "duplicate", "display-only"],
      },
    );
    assert.deepStrictEqual(read([{ ...assigned, environment: personal }], [legacy]), {
      status: "read",
      rows: ["duplicate", "duplicate"],
    });
  });

  it("rejects malformed or unknown wire forms instead of treating them as empty", () => {
    for (const body of [
      null,
      [],
      {},
      { environments: [] },
      { ...empty, schema: "unknown" },
      { ...empty, personal: [] },
      { ...empty, personal: [legacy, legacy, legacy, legacy] },
      { ...empty, personal: [assigned] },
      { ...empty, personal: [{ ...legacy, environment: view }] },
    ]) {
      assert.deepStrictEqual(classifyDirectory(200, body), { status: "malformed" });
    }
    for (const row of [
      view,
      legacy,
      { ...assigned, organizationId: "bad" },
      { ...assigned, record: "unknown" },
      { ...assigned, record: "absent" },
      { ...assigned, record: "invalid" },
    ]) {
      assert.deepStrictEqual(read([row]), { status: "malformed" });
    }
    for (const patch of [
      { id: "bad" },
      { kind: "work", extra: true },
      { access: "service" },
      { state: "unknown" },
      { baseHost: "bad.example.lazurio.io/path" },
      { apps: ["t3code", "t3code"] },
      { apps: ["t3code", "launchpad"] },
      { apps: [] },
      { apps: Array.from({ length: 17 }, (_, i) => String(100 + i)) },
    ]) {
      assert.deepStrictEqual(read([{ ...assigned, environment: { ...view, ...patch } }]), {
        status: "malformed",
      });
    }
  });

  it("never converts a refusal, outage or client error into a successful read", () => {
    for (const [status, error, expected] of [
      [400, "invalid_request", "request-error"],
      [401, "unauthorized", "unauthorized"],
      [403, "insufficient_scope", "insufficient-scope"],
      [404, "not_found", "request-error"],
      [503, "environment_directory_unavailable", "unavailable"],
      [502, "unexpected", "unavailable"],
    ] as const) {
      assert.deepStrictEqual(classifyDirectory(status, { error }), { status: expected });
      assert.deepStrictEqual(classifyDirectory(status, empty), { status: expected });
      const current = { ...assigned, environment: { ...view, kind: "work" } };
      assert.deepStrictEqual(classifyDirectory(status, { ...empty, environments: [current] }), {
        status: expected,
      });
    }
  });
});
