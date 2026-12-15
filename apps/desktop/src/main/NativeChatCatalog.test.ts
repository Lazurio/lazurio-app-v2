import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { chatTargetOf, makeCatalog, noEnvironments } from "./NativeChatCatalog.ts";

// Record views as Lazurio Auth's person's read answers them, after the cases of Auth's table
// (workspace/environment-directory-cases.json), with only the fields the app reads.
const record = (
  id: string,
  kind: string,
  baseHost: string,
  apps: ReadonlyArray<string>,
  state = "active",
) => ({ id, kind, baseHost, apps, state, gatewayClientId: "ignored" });

const TEAM = record("00000000-0000-4000-8000-0000000e0001", "team", "team-01.example.lazurio.io", [
  "launchpad",
  "t3code",
]);
const PERSONAL = record(
  "00000000-0000-4000-8000-0000000e0101",
  "personal",
  "david.personal.lazurio.io",
  ["buddy", "launchpad", "t3code"],
);

describe("NativeChatCatalog", () => {
  it("takes an active record that lists t3code: its id, kind, and its Chat's origin by Auth's rule", () => {
    assert.deepStrictEqual(Option.getOrUndefined(chatTargetOf(TEAM)), {
      environmentId: "00000000-0000-4000-8000-0000000e0001",
      kind: "team",
      access: "own",
      chatOrigin: "https://t3code.team-01.example.lazurio.io",
      launchpadOrigin: "https://launchpad.team-01.example.lazurio.io",
    });
    assert.deepStrictEqual(
      Option.getOrUndefined(chatTargetOf(PERSONAL))?.chatOrigin,
      "https://t3code.david.personal.lazurio.io",
    );
  });

  it.each([
    {
      case: "without access, as the person's read lists only their own",
      access: undefined,
      is: "own",
    },
    { case: "the person's own, assignee", access: "assignee", is: "own" },
    { case: "someone else's, service", access: "service", is: "service" },
    { case: "of an access the app does not know", access: "observer", is: "service" },
    { case: "of an access that is no word", access: 3, is: "service" },
  ])("takes a record $case", ({ access, is }) => {
    const record = access === undefined ? TEAM : { ...TEAM, access };
    assert.strictEqual(Option.getOrThrow(chatTargetOf(record)).access, is);
    const catalog = makeCatalog([record]);
    assert.deepStrictEqual(
      catalog.accessOfEnvironment("00000000-0000-4000-8000-0000000e0001"),
      Option.some(is),
    );
  });

  it("gives the kind of a listed Environment's record, and none of another", () => {
    const catalog = makeCatalog([TEAM, PERSONAL]);
    assert.deepStrictEqual(
      catalog.kindOf("00000000-0000-4000-8000-0000000e0001"),
      Option.some("team"),
    );
    assert.deepStrictEqual(catalog.kindOf("00000000-0000-4000-8000-0000000e0999"), Option.none());
    assert.deepStrictEqual(
      catalog.launchpadOf("00000000-0000-4000-8000-0000000e0001"),
      Option.some("https://launchpad.team-01.example.lazurio.io"),
    );
    assert.deepStrictEqual(
      catalog.launchpadOf("00000000-0000-4000-8000-0000000e0999"),
      Option.none(),
    );
    const personal = Option.getOrThrow(chatTargetOf(PERSONAL)).environmentId;
    assert.deepStrictEqual(catalog.kindOf(personal), Option.some("personal"));
  });

  it.each([
    [
      "prepared",
      record(
        "00000000-0000-4000-8000-0000000e0003",
        "work",
        "work-07.example.lazurio.io",
        ["launchpad", "t3code"],
        "prepared",
      ),
    ],
    [
      "retired",
      record(
        "00000000-0000-4000-8000-0000000e0108",
        "work",
        "ota.example.lazurio.io",
        ["launchpad", "t3code"],
        "retired",
      ),
    ],
    [
      "an unknown state",
      record(
        "00000000-0000-4000-8000-0000000e000d",
        "team",
        "team-05.example.lazurio.io",
        ["t3code"],
        "suspended",
      ),
    ],
    ["marked invalid by Auth", { id: "00000000-0000-4000-8000-0000000e0009", state: "invalid" }],
    [
      "without t3code",
      record("00000000-0000-4000-8000-0000000e0005", "services", "services-01.example.lazurio.io", [
        "launchpad",
      ]),
    ],
    [
      "an address written as an app",
      record("00000000-0000-4000-8000-0000000e000f", "team", "team-06.example.lazurio.io", [
        "https://t3code.team-06.example.lazurio.io",
      ]),
    ],
    [
      "unsorted apps",
      record("00000000-0000-4000-8000-0000000e000c", "team", "team-04.example.lazurio.io", [
        "t3code",
        "launchpad",
      ]),
    ],
    ["an id that is no UUID", record("team-08", "team", "team-08.example.lazurio.io", ["t3code"])],
    [
      "a personal record outside the personal zone",
      record("00000000-0000-4000-8000-0000000e0102", "personal", "jana.example.lazurio.io", [
        "t3code",
      ]),
    ],
    [
      "a work record in the personal zone",
      record("00000000-0000-4000-8000-0000000e0106", "work", "eva.personal.lazurio.io", [
        "launchpad",
        "t3code",
      ]),
    ],
    [
      "a host outside lazurio.io",
      record("00000000-0000-4000-8000-0000000e0010", "team", "team-01.example.example.com", [
        "t3code",
      ]),
    ],
    [
      "a label after lazurio.io",
      record("00000000-0000-4000-8000-0000000e0013", "team", "team-01.example.lazurio.io.example", [
        "t3code",
      ]),
    ],
    [
      "a host of more labels",
      record("00000000-0000-4000-8000-0000000e0011", "team", "a.team-01.example.lazurio.io", [
        "t3code",
      ]),
    ],
    [
      "an unknown kind",
      record("00000000-0000-4000-8000-0000000e0012", "guest", "guest-01.example.lazurio.io", [
        "t3code",
      ]),
    ],
  ] as const)("gives no Chat target for a record %s", (_case, view) => {
    assert.isTrue(Option.isNone(chatTargetOf(view)));
  });

  it("lists only the targets of the source's records, never one twice", () => {
    const duplicate = record(
      "00000000-0000-4000-8000-0000000e0001",
      "team",
      "team-07.example.lazurio.io",
      ["t3code"],
    );
    const catalog = makeCatalog([TEAM, PERSONAL, duplicate]);
    // Auth answers a read with an id twice as an error: the app lists neither.
    assert.deepStrictEqual(
      catalog.listAvailable().map((choice) => choice.environmentId),
      ["00000000-0000-4000-8000-0000000e0101"],
    );
    assert.isTrue(Option.isNone(catalog.resolveTarget("00000000-0000-4000-8000-0000000e0001")));
    assert.deepStrictEqual(
      Option.getOrUndefined(catalog.resolveTarget("00000000-0000-4000-8000-0000000e0101")),
      {
        environmentId: "00000000-0000-4000-8000-0000000e0101",
        chatOrigin: "https://t3code.david.personal.lazurio.io",
      },
    );
  });

  it.each([
    ["retired", { ...TEAM, state: "retired" }],
    ["prepared", { ...TEAM, state: "prepared" }],
    ["marked invalid by Auth", { id: TEAM.id, state: "invalid" }],
    ["without t3code", { ...TEAM, apps: ["launchpad"] }],
  ] as const)(
    "lists no Environment whose id comes again in a record %s, which is no target itself",
    (_case, duplicate) => {
      const catalog = makeCatalog([TEAM, duplicate]);
      assert.deepStrictEqual(catalog.listAvailable(), []);
      assert.isTrue(Option.isNone(catalog.resolveTarget(TEAM.id)));
    },
  );

  it("knows no Environment while Auth has no read for the app", () => {
    const catalog = makeCatalog(noEnvironments.views());
    assert.deepStrictEqual(catalog.listAvailable(), []);
    assert.isFalse(catalog.knowsLaunchpad("https://launchpad.team-01.example.lazurio.io"));
  });

  it("keeps Chat without constructing or trusting an unlisted Launchpad, even for saved names", () => {
    const chatOnly = { ...TEAM, apps: ["t3code"] };
    const unlisted = "https://launchpad.team-01.example.lazurio.io";
    const savedReads: string[] = [];
    const catalog = makeCatalog([PERSONAL, chatOnly], (origin) => {
      savedReads.push(origin);
      return { name: "Saved", organization: "Saved Organization" };
    });
    assert.deepStrictEqual(savedReads, ["https://launchpad.david.personal.lazurio.io"]);
    assert.deepStrictEqual(Option.getOrThrow(chatTargetOf(chatOnly)), {
      environmentId: TEAM.id,
      kind: "team",
      access: "own",
      chatOrigin: "https://t3code.team-01.example.lazurio.io",
    });
    assert.deepStrictEqual(Option.getOrThrow(catalog.resolveTarget(TEAM.id)), {
      environmentId: TEAM.id,
      chatOrigin: "https://t3code.team-01.example.lazurio.io",
    });
    assert.isTrue(Option.isNone(catalog.launchpadOf(TEAM.id)));
    assert.isFalse(catalog.knowsLaunchpad(unlisted));
    let changes = 0;
    const stop = catalog.onNamesChanged(() => {
      changes += 1;
    });
    catalog.updateNames(unlisted, { name: "Visited", organization: "Other" });
    stop();
    assert.strictEqual(changes, 0);
    assert.deepStrictEqual(catalog.labelOf(TEAM.id), { name: "Team 01" });
    assert.deepStrictEqual(catalog.listAvailable().at(1), {
      environmentId: TEAM.id,
      name: "Team 01",
    });
  });

  it.each([{ apps: ["launchpad"] }, { apps: ["buddy"] }, { apps: [] }])(
    "keeps records without Chat outside this catalog ($apps)",
    ({ apps }) => {
      const catalog = makeCatalog([{ ...TEAM, apps }], () =>
        assert.fail("unexpected saved names read"),
      );
      assert.deepStrictEqual(catalog.listAvailable(), []);
      assert.isTrue(Option.isNone(catalog.resolveTarget(TEAM.id)));
      assert.isTrue(Option.isNone(catalog.launchpadOf(TEAM.id)));
      assert.isFalse(catalog.knowsLaunchpad("https://launchpad.team-01.example.lazurio.io"));
    },
  );

  it("names a listed Environment from its Launchpad, and a visited Launchpad adds none", () => {
    const catalog = makeCatalog([TEAM], (origin) =>
      origin === "https://launchpad.team-01.example.lazurio.io"
        ? { name: "Tým Alfa", organization: "Ukázková Organizace" }
        : undefined,
    );
    assert.deepStrictEqual(catalog.labelOf("00000000-0000-4000-8000-0000000e0001"), {
      name: "Tým Alfa",
      organization: "Ukázková Organizace",
    });
    catalog.updateNames("https://launchpad.team-01.example.lazurio.io", { name: "Tým Beta" });
    assert.strictEqual(catalog.labelOf("00000000-0000-4000-8000-0000000e0001").name, "Tým Beta");

    // An Environment Auth did not list stays out, however its Launchpad was seen.
    const visited = "https://launchpad.team-alpha.acme.lazurio.io";
    assert.isFalse(catalog.knowsLaunchpad(visited));
    catalog.updateNames(visited, { name: "Not listed" });
    assert.deepStrictEqual(
      catalog.listAvailable().map((choice) => choice.environmentId),
      ["00000000-0000-4000-8000-0000000e0001"],
    );
    assert.deepStrictEqual(catalog.labelOf("unknown"), { name: "unknown" });
  });

  it("tells its listeners when a Launchpad named an Environment, and only then", () => {
    const catalog = makeCatalog([TEAM]);
    let told = 0;
    const stop = catalog.onNamesChanged(() => {
      told += 1;
    });
    catalog.updateNames("https://launchpad.elsewhere.example.lazurio.io", { name: "Jinde" });
    assert.strictEqual(told, 0);
    catalog.updateNames("https://launchpad.team-01.example.lazurio.io", {
      name: "Týmové Prostředí",
      organization: "Ukázková Organizace",
    });
    assert.strictEqual(told, 1);
    stop();
    catalog.updateNames("https://launchpad.team-01.example.lazurio.io", { name: "Znovu" });
    assert.strictEqual(told, 1);
  });
});
