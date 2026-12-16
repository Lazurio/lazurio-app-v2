import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  type AuthClientShape,
  type AuthState,
  type DirectoryNetwork,
  NativeChatPairingAuthError,
  NetworkDirectoryError,
  SignedOutError,
} from "./AuthClient.ts";
import type { DeviceStatus } from "../shared/bridge.ts";
import {
  entersOverview,
  follow,
  READ_AGAIN_AFTER,
  type ReadOptions,
  readSaved,
  type ReadOutcome,
  restartWhenIdle,
  routed,
  textOf,
} from "./NetworkDirectory.ts";
import * as TailnetDirectory from "./TailnetDirectory.ts";

const EXAMPLE: DirectoryNetwork = {
  tailnet: "lazurioexampleorganization",
  controlUrl: "https://headscale.lazurioexampleorganization.lazurio.io",
  domains: ["lazurioexampleorganization.lazurio.io"],
};
const OTHER: DirectoryNetwork = {
  tailnet: "another-org",
  controlUrl: "https://headscale.another-org.lazurio.io",
  domains: ["another-org.lazurio.io"],
};

describe("NetworkDirectory.textOf", () => {
  it.effect("keeps each network's zones as its suffixes, in the built-in directory's form", () =>
    Effect.gen(function* () {
      const text = textOf([OTHER, EXAMPLE]);
      // The same networks in any order give the same text.
      assert.strictEqual(text, textOf([EXAMPLE, OTHER]));
      const directory = yield* TailnetDirectory.fromText(text, "Desktop-1");
      assert.deepStrictEqual(
        directory.tailnets.map(({ tailnet, controlUrl, domains }) => ({
          tailnet,
          controlUrl,
          domains,
        })),
        [
          {
            tailnet: "another-org",
            controlUrl: OTHER.controlUrl,
            domains: ["another-org.lazurio.io"],
          },
          {
            tailnet: "lazurioexampleorganization",
            controlUrl: EXAMPLE.controlUrl,
            domains: ["lazurioexampleorganization.lazurio.io"],
          },
        ],
      );
    }),
  );

  it.effect("guesses no suffix for a network without zones, so it joins nothing", () =>
    Effect.gen(function* () {
      const directory = yield* TailnetDirectory.fromText(
        textOf([{ tailnet: "odd", controlUrl: "https://headscale.odd.lazurio.io" }]),
        "Desktop-1",
      );
      assert.deepStrictEqual(directory.tailnets, []);
      assert.deepStrictEqual(directory.refused, [
        { tailnet: "odd", reason: "it names no DNS suffix" },
      ]);
    }),
  );
});

// A signed-out app that a test signs in, whose directory answers what the test sets.
const fakeAuth = (
  answer: () => Effect.Effect<ReadonlyArray<DirectoryNetwork>, NetworkDirectoryError>,
) =>
  Effect.gen(function* () {
    const state = yield* SubscriptionRef.make<AuthState>("signedOut");
    let reads = 0;
    const auth: AuthClientShape = {
      state: SubscriptionRef.get(state),
      sessionId: SubscriptionRef.get(state).pipe(
        Effect.map((now) => (now === "signedIn" ? Option.some("test-session") : Option.none())),
      ),
      account: Effect.succeedNone,
      chatAccount: Effect.succeed({
        status: "signed-out" as const,
        account: Option.none(),
        sessionId: Option.none(),
      }),
      chatAccountChanges: Stream.empty,
      verifyAccount: Effect.fail(new SignedOutError()),
      changes: SubscriptionRef.changes(state),
      signIn: SubscriptionRef.set(state, "signedIn"),
      signInElsewhere: SubscriptionRef.set(state, "signedIn"),
      otherAccount: Effect.succeedNone,
      dismissOtherAccount: Effect.void,
      finishElsewhere: () => Effect.void,
      signOut: SubscriptionRef.set(state, "signedOut"),
      revokeLeftOver: Effect.void,
      signOutUnrevoked: Effect.succeed(false),
      signOutRetries: Effect.succeed(false),
      signOutLocalProblem: Effect.succeedNone,
      handOver: () => Effect.die("no hand-over here"),
      accountName: Effect.succeedNone,
      networks: Effect.suspend(() => {
        reads += 1;
        return answer();
      }),
      environmentDirectory: () => Effect.die("unexpected Environment directory read"),
      nativeChatPairingToken: Effect.fail(
        new NativeChatPairingAuthError({ reason: "scope-not-granted" }),
      ),
    };
    return { auth, reads: () => reads, signOut: SubscriptionRef.set(state, "signedOut") };
  });

const withFollow = <E>(
  answer: () => Effect.Effect<ReadonlyArray<DirectoryNetwork>, NetworkDirectoryError>,
  inUse: Option.Option<string>,
  test: (setup: {
    readonly auth: AuthClientShape;
    readonly reads: () => number;
    readonly signOut: Effect.Effect<void>;
    readonly savedPath: string;
    readonly changes: () => number;
    readonly outcomes: ReadonlyArray<ReadOutcome>;
    // Waits until the read after the latest sign-in is handled.
    readonly handled: Effect.Effect<void>;
  }) => Effect.Effect<void, E, FileSystem.FileSystem>,
  extra: Pick<ReadOptions, "overviewEntered" | "readAgainAfter"> = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const savedPath = (yield* Path.Path).join(directory, "network-directory.json");
    const { auth, reads, signOut } = yield* fakeAuth(answer);
    const done = yield* Queue.unbounded<void>();
    let changes = 0;
    const outcomes: Array<ReadOutcome> = [];
    yield* follow({
      auth,
      savedPath,
      inUse,
      computer: "Desktop-1",
      onRead: (outcome) =>
        Effect.sync(() => {
          outcomes.push(outcome);
        }),
      changed: Effect.sync(() => {
        changes += 1;
      }),
      handled: Queue.offer(done, undefined).pipe(Effect.asVoid),
      ...extra,
    });
    yield* test({
      auth,
      reads,
      signOut,
      savedPath,
      changes: () => changes,
      outcomes,
      handled: Queue.take(done),
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const kinds = (outcomes: ReadonlyArray<ReadOutcome>) => outcomes.map((outcome) => outcome.kind);

describe("NetworkDirectory.follow", () => {
  it.effect("saves the person's networks after a sign-in and starts the app again with them", () =>
    withFollow(
      () => Effect.succeed([EXAMPLE]),
      Option.none(),
      ({ auth, reads, savedPath, changes, handled }) =>
        Effect.gen(function* () {
          assert.strictEqual(reads(), 0);
          yield* auth.signIn;
          yield* handled;
          assert.deepStrictEqual(yield* readSaved(savedPath), Option.some(textOf([EXAMPLE])));
          assert.strictEqual(changes(), 1);
        }),
    ),
  );

  it.effect("drops a list whose read was still waiting when the person signed out", () => {
    const asked = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    return withFollow(
      () =>
        Effect.sync(() => asked.resolve()).pipe(
          Effect.andThen(Effect.promise(() => answered.promise)),
          Effect.as([EXAMPLE]),
        ),
      Option.none(),
      ({ auth, signOut, savedPath, changes, outcomes, handled }) =>
        Effect.gen(function* () {
          yield* auth.signIn;
          // The sign-out comes while Lazurio Auth's answer is on its way.
          yield* Effect.promise(() => asked.promise);
          yield* signOut;
          answered.resolve();
          yield* handled;
          assert.isTrue(Option.isNone(yield* readSaved(savedPath)));
          assert.strictEqual(changes(), 0);
          assert.deepStrictEqual(kinds(outcomes), []);
        }),
    );
  });

  it.effect("starts nothing again when the list in use is the person's", () =>
    withFollow(
      () => Effect.succeed([EXAMPLE]),
      Option.some(textOf([EXAMPLE])),
      ({ auth, savedPath, changes, handled }) =>
        Effect.gen(function* () {
          yield* auth.signIn;
          yield* handled;
          assert.deepStrictEqual(yield* readSaved(savedPath), Option.some(textOf([EXAMPLE])));
          assert.strictEqual(changes(), 0);
        }),
    ),
  );

  it.effect("keeps the last list when Auth refuses or answers nothing the app accepts", () => {
    const answers: Array<Effect.Effect<ReadonlyArray<DirectoryNetwork>, NetworkDirectoryError>> = [
      Effect.fail(new NetworkDirectoryError({ reason: "unavailable", status: 503 })),
      Effect.succeed([
        {
          tailnet: "outside",
          controlUrl: "https://headscale.example.com",
          domains: ["example.com"],
        },
      ]),
    ];
    return withFollow(
      () => answers.shift() ?? Effect.die("no more answers"),
      Option.some(textOf([EXAMPLE])),
      ({ auth, signOut, savedPath, changes, handled }) =>
        Effect.gen(function* () {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            yield* auth.signIn;
            yield* handled;
            yield* signOut;
          }
          assert.isTrue(Option.isNone(yield* readSaved(savedPath)));
          assert.strictEqual(changes(), 0);
        }),
    );
  });

  it.effect("replaces the list with an empty answer: a person in no Organization joins none", () =>
    withFollow(
      () => Effect.succeed([]),
      Option.some(textOf([EXAMPLE])),
      ({ auth, savedPath, changes, outcomes, handled }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.writeFileString(savedPath, textOf([EXAMPLE]));
          yield* auth.signIn;
          yield* handled;
          assert.deepStrictEqual(yield* readSaved(savedPath), Option.some(textOf([])));
          assert.deepStrictEqual(
            (yield* TailnetDirectory.fromText(textOf([]), "Desktop-1")).tailnets,
            [],
          );
          assert.strictEqual(changes(), 1);
          assert.deepStrictEqual(outcomes, [{ kind: "read", byControlServer: [], skipped: [] }]);
        }),
    ),
  );

  it.effect("starts nothing again when the empty list is the one in use", () =>
    withFollow(
      () => Effect.succeed([]),
      Option.some(textOf([])),
      ({ auth, changes, handled }) =>
        Effect.gen(function* () {
          yield* auth.signIn;
          yield* handled;
          assert.strictEqual(changes(), 0);
        }),
    ),
  );

  // Auth's contract (Required consumer proof): a network answered without its zones is routed by
  // the one suffix of its control server and never keeps the person's other networks out.
  it.effect("routes a network without zones by its control server and uses the others", () =>
    withFollow(
      () =>
        Effect.succeed([
          EXAMPLE,
          { tailnet: "zoneless", controlUrl: "https://headscale.zoneless.lazurio.io" },
        ]),
      Option.some(textOf([EXAMPLE])),
      ({ auth, savedPath, changes, outcomes, handled }) =>
        Effect.gen(function* () {
          yield* auth.signIn;
          yield* handled;
          const routedText = textOf([
            EXAMPLE,
            {
              tailnet: "zoneless",
              controlUrl: "https://headscale.zoneless.lazurio.io",
              domains: ["zoneless.lazurio.io"],
            },
          ]);
          assert.deepStrictEqual(yield* readSaved(savedPath), Option.some(routedText));
          assert.strictEqual(changes(), 1);
          assert.deepStrictEqual(outcomes, [
            { kind: "read", byControlServer: ["zoneless"], skipped: [] },
          ]);
          const directory = yield* TailnetDirectory.fromText(routedText, "Desktop-1");
          assert.deepStrictEqual(
            directory.tailnets.map((tailnet) => [tailnet.tailnet, tailnet.domains]),
            [
              ["lazurioexampleorganization", ["lazurioexampleorganization.lazurio.io"]],
              ["zoneless", ["zoneless.lazurio.io"]],
            ],
          );
        }),
    ),
  );

  it.effect("leaves out a network without zones whose control server has another form", () =>
    withFollow(
      () =>
        Effect.succeed([
          EXAMPLE,
          { tailnet: "odd", controlUrl: "https://control.odd.lazurio.io" },
          {
            tailnet: "personal-net",
            controlUrl: "https://headscale.personal.lazurio.io",
            personal: true,
          },
        ]),
      Option.some(textOf([EXAMPLE])),
      ({ auth, savedPath, changes, outcomes, handled }) =>
        Effect.gen(function* () {
          yield* auth.signIn;
          yield* handled;
          assert.deepStrictEqual(yield* readSaved(savedPath), Option.some(textOf([EXAMPLE])));
          assert.strictEqual(changes(), 0);
          assert.deepStrictEqual(outcomes, [
            { kind: "read", byControlServer: [], skipped: ["odd", "personal-net"] },
          ]);
        }),
    ),
  );

  it.effect("keeps the last list when an entry without zones has an address it refuses", () => {
    // Each answer: one usable network beside an entry the app would leave out, but whose name or
    // control server it refuses; an Organization's entry and a personal one.
    const unsafe: Array<DirectoryNetwork> = [
      { tailnet: "outside", controlUrl: "https://outside.example" },
      { tailnet: "outside-personal", controlUrl: "https://outside.example", personal: true },
      { tailnet: "Bad Name", controlUrl: "https://headscale.bad.lazurio.io" },
      { tailnet: "plain-http", controlUrl: "http://headscale.plain.lazurio.io", personal: true },
    ];
    const answers = unsafe.map((entry) => Effect.succeed([EXAMPLE, entry]));
    return withFollow(
      () => answers.shift() ?? Effect.die("no more answers"),
      Option.some(textOf([OTHER])),
      ({ auth, signOut, savedPath, changes, outcomes, handled }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.writeFileString(savedPath, textOf([OTHER]));
          for (let attempt = 0; attempt < unsafe.length; attempt += 1) {
            yield* auth.signIn;
            yield* handled;
            yield* signOut;
          }
          assert.deepStrictEqual(yield* readSaved(savedPath), Option.some(textOf([OTHER])));
          assert.strictEqual(changes(), 0);
          assert.deepStrictEqual(
            outcomes,
            unsafe.map((entry) => ({
              kind: "not-read",
              problem: { code: "refused", tailnets: [entry.tailnet] },
            })),
          );
        }),
    );
  });

  it("routes only an Organization's network of the exact control server form by its suffix", () => {
    const routes = routed([
      EXAMPLE,
      { tailnet: "plain", controlUrl: "https://headscale.plain.lazurio.io" },
      { tailnet: "empty", controlUrl: "https://headscale.empty.lazurio.io", domains: [] },
      { tailnet: "deep", controlUrl: "https://headscale.a.b.lazurio.io" },
      { tailnet: "ai", controlUrl: "https://headscale.x.lazurio.ai" },
      { tailnet: "port", controlUrl: "https://headscale.port.lazurio.io:8443" },
      { tailnet: "http", controlUrl: "http://headscale.http.lazurio.io" },
      { tailnet: "own", controlUrl: "https://headscale.own.lazurio.io", personal: true },
    ]);
    assert.deepStrictEqual(routes.byControlServer, ["plain", "empty"]);
    assert.deepStrictEqual(routes.skipped, ["deep", "ai", "port", "http", "own"]);
    assert.deepStrictEqual(
      routes.networks.map((network) => [network.tailnet, network.domains]),
      [
        ["lazurioexampleorganization", ["lazurioexampleorganization.lazurio.io"]],
        ["plain", ["plain.lazurio.io"]],
        ["empty", ["empty.lazurio.io"]],
      ],
    );
  });

  it.effect("keeps the last list when a name occurs twice, a skipped network's too", () =>
    withFollow(
      () =>
        Effect.succeed([
          EXAMPLE,
          { tailnet: EXAMPLE.tailnet, controlUrl: "https://control.odd.lazurio.io" },
        ]),
      Option.some(textOf([OTHER])),
      ({ auth, savedPath, changes, outcomes, handled }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.writeFileString(savedPath, textOf([OTHER]));
          yield* auth.signIn;
          yield* handled;
          assert.deepStrictEqual(yield* readSaved(savedPath), Option.some(textOf([OTHER])));
          assert.strictEqual(changes(), 0);
          assert.deepStrictEqual(outcomes, [
            {
              kind: "not-read",
              problem: { code: "refused", tailnets: ["lazurioexampleorganization"] },
            },
          ]);
        }),
    ),
  );

  it.effect("says the read failed when the list cannot be saved, and starts nothing again", () =>
    withFollow(
      () => Effect.succeed([EXAMPLE]),
      Option.none(),
      ({ auth, savedPath, changes, outcomes, handled }) =>
        Effect.gen(function* () {
          // A directory where the file goes: neither read nor written.
          yield* (yield* FileSystem.FileSystem).makeDirectory(savedPath);
          yield* auth.signIn;
          yield* handled;
          assert.deepStrictEqual(outcomes, [
            { kind: "not-read", problem: { code: "not-saved", tailnets: [] } },
          ]);
          assert.strictEqual(changes(), 0);
        }),
    ),
  );

  it.effect("reads again at each sign-in and never while signed out", () =>
    withFollow(
      () => Effect.succeed([EXAMPLE]),
      Option.some(textOf([EXAMPLE])),
      ({ auth, reads, signOut, handled }) =>
        Effect.gen(function* () {
          yield* auth.signIn;
          yield* handled;
          yield* signOut;
          assert.strictEqual(reads(), 1);
          yield* auth.signIn;
          yield* handled;
          assert.strictEqual(reads(), 2);
        }),
    ),
  );

  it.effect("keeps the last complete list when one network of a new answer is refused", () =>
    withFollow(
      () =>
        Effect.succeed([
          OTHER,
          {
            tailnet: "outside",
            controlUrl: "https://headscale.outside.example.com",
            domains: ["outside.example.com"],
          },
        ]),
      Option.some(textOf([EXAMPLE])),
      ({ auth, savedPath, changes, outcomes, handled }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.writeFileString(savedPath, textOf([EXAMPLE]));
          yield* auth.signIn;
          yield* handled;
          assert.deepStrictEqual(yield* readSaved(savedPath), Option.some(textOf([EXAMPLE])));
          assert.strictEqual(changes(), 0);
          assert.deepStrictEqual(outcomes, [
            { kind: "not-read", problem: { code: "refused", tailnets: ["outside"] } },
          ]);
        }),
    ),
  );

  it.effect("asks for a new sign-in when the session lacks the directory's scope", () => {
    // A session from a version that asked only for the device scope, then a new sign-in.
    const answers: Array<Effect.Effect<ReadonlyArray<DirectoryNetwork>, NetworkDirectoryError>> = [
      Effect.fail(new NetworkDirectoryError({ reason: "scope-not-granted" })),
      Effect.fail(new NetworkDirectoryError({ reason: "unavailable", status: 503 })),
      Effect.succeed([EXAMPLE]),
    ];
    return withFollow(
      () => answers.shift() ?? Effect.die("no more answers"),
      Option.none(),
      ({ auth, outcomes, changes, handled }) =>
        Effect.gen(function* () {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            // A sign-in while signed in reads again too.
            yield* auth.signIn;
            yield* handled;
          }
          assert.deepStrictEqual(kinds(outcomes), ["needs-sign-in", "not-read", "read"]);
          assert.deepStrictEqual(outcomes[1], {
            kind: "not-read",
            problem: { code: "unavailable", status: 503, tailnets: [] },
          });
          assert.strictEqual(changes(), 1);
        }),
    );
  });

  it.effect("takes the suffixes Auth answers for a network that serves several zones", () =>
    Effect.gen(function* () {
      const shared: DirectoryNetwork = {
        tailnet: "shared-host",
        controlUrl: "https://headscale.shared-host.lazurio.io",
        domains: ["first-org.lazurio.io", "second-org.lazurio.io"],
      };
      const directory = yield* TailnetDirectory.fromText(textOf([shared]), "Desktop-1");
      assert.deepStrictEqual(
        directory.tailnets.map((tailnet) => tailnet.domains),
        [["first-org.lazurio.io", "second-org.lazurio.io"]],
      );
      // Tailnet.test.ts routes each such suffix through its network.
      // A suffix outside Lazurio's domains refuses the network whole.
      const outside = yield* TailnetDirectory.fromText(
        textOf([{ ...shared, domains: ["first-org.lazurio.io", "example.com"] }]),
        "Desktop-1",
      );
      assert.deepStrictEqual(outside.tailnets, []);
    }),
  );
});

describe("NetworkDirectory.restartWhenIdle", () => {
  it.effect("starts the app again only once no agent works or may work", () =>
    Effect.gen(function* () {
      // An agent at work, then one whose work was not confirmed ended, then none.
      const agents: Array<DeviceStatus["agent"]> = [
        { environmentId: "env-1", label: "Prostředí" },
        "unknown",
        null,
      ];
      let agent: DeviceStatus["agent"] = agents[0] ?? null;
      let restarts = 0;
      const fiber = yield* Effect.forkChild(
        restartWhenIdle(
          () => agent !== null,
          Effect.sync(() => {
            restarts += 1;
          }),
          "5 seconds",
        ),
      );
      yield* TestClock.adjust("10 seconds");
      assert.strictEqual(restarts, 0);
      agent = agents[1] ?? null;
      yield* TestClock.adjust("10 seconds");
      assert.strictEqual(restarts, 0);
      agent = agents[2] ?? null;
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(fiber);
      assert.strictEqual(restarts, 1);
    }),
  );
});

describe("NetworkDirectory.entersOverview", () => {
  it("is the Overview's page after a page that was not one", () => {
    const overview = "https://dashboard.lazurio.ai/";
    assert.isTrue(entersOverview(undefined, overview));
    assert.isTrue(entersOverview("https://auth.lazurio.ai/realms/workspace/protocol", overview));
    assert.isTrue(
      entersOverview("https://launchpad.a.b.lazurio.io/", "https://dashboard.lazurio.ai/x"),
    );
    // Moving within the Overview, or anywhere else, is no new moment.
    assert.isFalse(entersOverview(overview, "https://dashboard.lazurio.ai/organizations"));
    assert.isFalse(entersOverview(overview, "https://auth.lazurio.ai/realms/workspace"));
    // Only the Overview itself over HTTPS, never a look-alike.
    assert.isFalse(entersOverview(undefined, "http://dashboard.lazurio.ai/"));
    assert.isFalse(entersOverview(undefined, "https://dashboard.lazurio.ai.example.com/"));
    assert.isFalse(entersOverview(undefined, "https://dashboard.lazurio.ai:8443/"));
    assert.isFalse(entersOverview(undefined, "not an address"));
  });

  it("reads again 1 and 10 minutes after a sign-in", () => {
    assert.deepStrictEqual(READ_AGAIN_AFTER, ["1 minute", "9 minutes"]);
  });
});

describe("NetworkDirectory.follow, reading again", () => {
  // A new member's membership reaches Auth only once the Overview reads its catalog, a moment after
  // the app's own sign-in: the first read finds nothing, a later one their Organization's network.
  it.effect("takes the network that a read again finds after the sign-in's read found none", () => {
    const answers: Array<ReadonlyArray<DirectoryNetwork>> = [[], [EXAMPLE]];
    return withFollow(
      () => Effect.succeed(answers.shift() ?? [EXAMPLE]),
      Option.some(textOf([])),
      ({ auth, reads, savedPath, changes, handled }) =>
        Effect.gen(function* () {
          yield* auth.signIn;
          yield* handled;
          assert.strictEqual(changes(), 0);
          yield* TestClock.adjust("1 minute");
          yield* handled;
          assert.strictEqual(reads(), 2);
          assert.deepStrictEqual(yield* readSaved(savedPath), Option.some(textOf([EXAMPLE])));
          assert.strictEqual(changes(), 1);
          yield* TestClock.adjust("9 minutes");
          yield* handled;
          assert.strictEqual(reads(), 3);
          // No more reads after the last wait, until the next sign-in, start or entry into the Overview.
          yield* TestClock.adjust("1 hour");
          assert.strictEqual(reads(), 3);
        }),
    );
  });

  it.effect("reads again each time the window enters the Overview while signed in", () =>
    Effect.gen(function* () {
      const entered = yield* Queue.unbounded<void>();
      yield* withFollow(
        () => Effect.succeed([EXAMPLE]),
        Option.some(textOf([EXAMPLE])),
        ({ auth, reads, signOut, handled }) =>
          Effect.gen(function* () {
            yield* auth.signIn;
            yield* handled;
            yield* Queue.offer(entered, undefined);
            yield* handled;
            assert.strictEqual(reads(), 2);
            // Signed out, an entry reads nothing, and neither do the waits.
            yield* signOut;
            yield* Queue.offer(entered, undefined);
            yield* TestClock.adjust("10 minutes");
            assert.strictEqual(reads(), 2);
          }),
        { overviewEntered: Stream.fromQueue(entered) },
      );
    }),
  );

  // The person signs in to the Overview long after the start: the membership begins a moment
  // after that entry, and the read again a minute after it takes the network.
  it.effect("reads again a minute after an entry into the Overview, however late it comes", () =>
    Effect.gen(function* () {
      const entered = yield* Queue.unbounded<void>();
      let member = false;
      yield* withFollow(
        () => Effect.sync(() => (member ? [EXAMPLE] : [])),
        Option.some(textOf([])),
        ({ auth, reads, savedPath, changes, handled }) =>
          Effect.gen(function* () {
            yield* auth.signIn;
            yield* handled;
            yield* TestClock.adjust("1 minute");
            yield* handled;
            yield* TestClock.adjust("9 minutes");
            yield* handled;
            yield* TestClock.adjust("5 minutes");
            assert.strictEqual(reads(), 3);
            // 15 minutes after the start: the entry's own read comes before the membership.
            yield* Queue.offer(entered, undefined);
            yield* handled;
            assert.strictEqual(reads(), 4);
            assert.strictEqual(changes(), 0);
            member = true;
            yield* TestClock.adjust("1 minute");
            yield* handled;
            assert.strictEqual(reads(), 5);
            assert.deepStrictEqual(yield* readSaved(savedPath), Option.some(textOf([EXAMPLE])));
            assert.strictEqual(changes(), 1);
            // A later entry starts the waits anew: a read now and a minute after it, and the
            // earlier entry's read at 10 minutes (25 minutes after the start) no longer comes.
            yield* TestClock.adjust("7 minutes");
            yield* Queue.offer(entered, undefined);
            yield* handled;
            assert.strictEqual(reads(), 6);
            yield* TestClock.adjust("1 minute");
            yield* handled;
            assert.strictEqual(reads(), 7);
            yield* TestClock.adjust("90 seconds");
            assert.strictEqual(reads(), 7);
          }),
        { overviewEntered: Stream.fromQueue(entered) },
      );
    }),
  );

  // A read again is a second chance, not news: Auth out of reach then must not tell the person that
  // their networks could not be read, after the sign-in's read took them.
  it.effect("reports only a list a read again took, never its failure", () => {
    const answers: Array<Effect.Effect<ReadonlyArray<DirectoryNetwork>, NetworkDirectoryError>> = [
      Effect.succeed([EXAMPLE]),
      Effect.fail(new NetworkDirectoryError({ reason: "unavailable", status: 503 })),
      Effect.succeed([EXAMPLE, OTHER]),
    ];
    return withFollow(
      () => answers.shift() ?? Effect.die("no more answers"),
      Option.some(textOf([EXAMPLE])),
      ({ auth, outcomes, changes, handled }) =>
        Effect.gen(function* () {
          yield* auth.signIn;
          yield* handled;
          yield* TestClock.adjust("1 minute");
          yield* handled;
          assert.deepStrictEqual(kinds(outcomes), ["read"]);
          yield* TestClock.adjust("9 minutes");
          yield* handled;
          assert.deepStrictEqual(kinds(outcomes), ["read", "read"]);
          assert.strictEqual(changes(), 1);
        }),
    );
  });

  it.effect("saves through a file of its own that takes the old list's place", () =>
    withFollow(
      () => Effect.succeed([EXAMPLE]),
      Option.none(),
      ({ auth, savedPath, handled }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          // A file left by a stop during an earlier write is replaced, not appended to.
          yield* fileSystem.writeFileString(`${savedPath}.new`, "left over");
          yield* fileSystem.writeFileString(savedPath, textOf([OTHER]));
          yield* auth.signIn;
          yield* handled;
          assert.deepStrictEqual(yield* readSaved(savedPath), Option.some(textOf([EXAMPLE])));
          assert.isFalse(yield* fileSystem.exists(`${savedPath}.new`));
        }),
    ),
  );
});
