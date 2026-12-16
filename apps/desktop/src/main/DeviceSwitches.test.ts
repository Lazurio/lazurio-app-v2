import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { DeviceStatus, DeviceSwitchStatus } from "../shared/bridge.ts";
import type { EnvironmentNames } from "../shared/environmentName.ts";
import {
  AuthUnreachableError,
  HandOverError,
  NativeChatPairingAuthError,
  SignedOutError,
  SignOutError,
  type AuthClientShape,
  type AuthState,
  type HandOver,
  SignInError,
} from "./AuthClient.ts";
import * as DeviceEnvironments from "./DeviceEnvironments.ts";
import * as DeviceService from "./DeviceService.ts";
import { run, withoutDevice, type DeviceSwitches } from "./DeviceSwitches.ts";
import { fakeHelper, type FakeHelper, type Reply } from "./fake-device-connection.ts";
import * as MacPermissions from "./MacPermissions.ts";

const ORIGIN = "https://launchpad.bob.example-org.lazurio.io";
const OTHER = "https://launchpad.carol.example-org.lazurio.io";
const HOST = "launchpad.bob.example-org.lazurio.io";

// A hand-over as Lazurio Auth gives it: 43 characters of base64url, unique per call.
const handOverNumber = (index: number) =>
  `HANDOVER${String(index).padStart(4, "0")}`.padEnd(43, "x");

type HandOverAnswer = "ok" | HandOverError | AuthUnreachableError | SignedOutError;
type SignInAnswer = "ok" | SignInError | AuthUnreachableError;

// The app's AuthClient as the switches use it: the test answers each sign-in and each hand-over.
const fakeAuth = (initial: AuthState) =>
  Effect.gen(function* () {
    const state = yield* SubscriptionRef.make<AuthState>(initial);
    const signIns = yield* Queue.unbounded<SignInAnswer>();
    const handOverAnswers: Array<HandOverAnswer> = [];
    const handOverOrigins: Array<string> = [];
    const calls = { signIn: 0, signOut: 0 };
    const signOutAnswers: Array<"ok" | "not-removed"> = [];
    let issued = 0;
    const shape: AuthClientShape = {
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
      // The ID token's name, once signed in.
      accountName: SubscriptionRef.get(state).pipe(
        Effect.map((now) => (now === "signedIn" ? Option.some("Bob Novák") : Option.none())),
      ),
      changes: SubscriptionRef.changes(state),
      signIn: Effect.gen(function* () {
        calls.signIn += 1;
        const answer = yield* Queue.take(signIns);
        if (answer !== "ok") return yield* answer;
        yield* SubscriptionRef.set(state, "signedIn");
      }),
      signInElsewhere: Effect.die("no sign-in elsewhere here"),
      otherAccount: Effect.succeedNone,
      dismissOtherAccount: Effect.void,
      finishElsewhere: () => Effect.void,
      networks: Effect.succeed([]),
      environmentDirectory: () => Effect.die("unexpected Environment directory read"),
      nativeChatPairingToken: Effect.fail(
        new NativeChatPairingAuthError({ reason: "scope-not-granted" }),
      ),
      signOut: Effect.gen(function* () {
        calls.signOut += 1;
        yield* SubscriptionRef.set(state, "signedOut");
        if (signOutAnswers.shift() === "not-removed") {
          return yield* new SignOutError({ reason: "session-not-removed" });
        }
      }),
      revokeLeftOver: Effect.void,
      signOutUnrevoked: Effect.succeed(false),
      signOutRetries: Effect.succeed(false),
      signOutLocalProblem: Effect.succeedNone,
      handOver: (origin) =>
        Effect.gen(function* () {
          handOverOrigins.push(origin);
          if ((yield* SubscriptionRef.get(state)) === "signedOut") {
            return yield* new SignedOutError();
          }
          const answer = handOverAnswers.shift() ?? "ok";
          if (answer !== "ok") {
            // A refused refresh ends the session, as AuthClient does.
            if (answer._tag === "SignedOutError") yield* SubscriptionRef.set(state, "signedOut");
            return yield* answer;
          }
          issued += 1;
          return {
            handOver: Redacted.make(handOverNumber(issued), { label: "handOver" }),
            expiresIn: Duration.seconds(60),
          } satisfies HandOver;
        }),
    };
    return { shape, state, signIns, handOverAnswers, handOverOrigins, signOutAnswers, calls };
  });

const memoryEnvironments = (
  origins: ReadonlyArray<string>,
  leftOn: ReadonlyArray<string> = [],
  // The file cannot be written when a consent is revoked.
  revokeFails = false,
) => {
  let list = [...origins];
  const names = new Map<string, EnvironmentNames>();
  const on = new Set(leftOn);
  const environments: DeviceEnvironments.DeviceEnvironments = {
    origins: () => list,
    names: (origin) => names.get(origin) ?? {},
    add: (origin) =>
      Effect.sync(() => {
        if (!list.includes(origin)) list = [...list, origin];
      }),
    remove: (origin) =>
      Effect.sync(() => {
        list = list.filter((known) => known !== origin);
        names.delete(origin);
      }),
    setNames: (origin, next) =>
      Effect.sync(() => {
        if (list.includes(origin)) names.set(origin, next);
      }),
    leftOn: (origin) => list.includes(origin) && on.has(origin),
    setLeftOn: (origin, next) =>
      !next && revokeFails
        ? Effect.fail(new DeviceEnvironments.DeviceEnvironmentsError({ path: "/data/list.json" }))
        : Effect.sync(() => {
            if (!list.includes(origin)) return;
            if (next) on.add(origin);
            else on.delete(origin);
          }),
  };
  return environments;
};

// What the Environments' Lazurio answers for their names: the test queues one answer per read.
const fakeNames = () =>
  Effect.gen(function* () {
    const answers = yield* Queue.unbounded<Option.Option<EnvironmentNames>>();
    // Each read as it starts; the switches read one at a time, so a read that starts means the
    // one before it ended.
    const asked = yield* Queue.unbounded<string>();
    const reads: Array<string> = [];
    const readNames = (origin: string) =>
      Effect.gen(function* () {
        reads.push(origin);
        yield* Queue.offer(asked, origin);
        return yield* Queue.take(answers);
      });
    return { answers, asked, reads, readNames };
  });

// The Device helper answers StartChannel with Connecting and StopChannel with Off, as the real one.
const answerChannels = (helper: FakeHelper) =>
  helper.answers.push((kind): Reply | undefined => {
    if (kind.case === "startChannel") {
      return {
        case: "channelState",
        value: {
          environmentId: kind.value.environmentId,
          state: { case: "connecting", value: { failedAttempts: 0 } },
        },
      };
    }
    if (kind.case === "stopChannel") {
      return {
        case: "channelState",
        value: { environmentId: kind.value.environmentId, state: { case: "off", value: {} } },
      };
    }
    return undefined;
  });

// macOS as the switches see it: the test sets what is allowed and counts the reads.
// MacPermissions as before the guide: no offer at the start, and no file.
const withoutGuide = (platform: string, system: MacPermissions.PermissionSystem) =>
  MacPermissions.make({
    platform,
    system,
    store: { read: Effect.succeed({}), write: () => Effect.void },
    offer: false,
  });

const fakeMac = (allowed: { accessibility: boolean; screen: boolean }) => {
  const reads = { count: 0 };
  const system: MacPermissions.PermissionSystem = {
    read: Effect.sync(() => {
      reads.count += 1;
      return { ...allowed };
    }),
    enlist: () => Effect.void,
    openPane: () => Effect.void,
    captureOnce: Effect.succeed(true),
    restart: Effect.void,
  };
  return { allowed, reads, system };
};

const setUp = (options: {
  readonly account: AuthState;
  readonly origins?: ReadonlyArray<string>;
  readonly environments?: DeviceEnvironments.DeviceEnvironments;
  readonly permissions?: MacPermissions.MacPermissions;
  // The helper refuses its configuration, so it never gets ready.
  readonly helperFails?: boolean;
}) =>
  Effect.gen(function* () {
    const helper = yield* fakeHelper;
    answerChannels(helper);
    if (options.helperFails === true) {
      helper.answers.unshift((kind) =>
        kind.case === "configureDevice"
          ? { case: "failure", value: { code: "internal", message: "could not start" } }
          : undefined,
      );
    }
    const device = yield* DeviceService.run({
      connection: helper.connection,
      dataDirectory: "/data/device",
      computerName: "Work laptop",
      tailnets: {
        proxyFor: (host) =>
          host === HOST
            ? Option.some({
                $typeName: "lazurio.app.tailnet.v1.ProxyEndpoint" as const,
                host: "127.0.0.1",
                port: 41000,
                username: "u",
                password: "p",
              })
            : Option.none(),
      },
    });
    const auth = yield* fakeAuth(options.account);
    const names = yield* fakeNames();
    // What the app told the person about switches that went off by themselves.
    const notices = yield* Queue.unbounded<{
      readonly origin: string;
      readonly problem: unknown;
    }>();
    const switches = yield* run({
      device,
      auth: auth.shape,
      environments: options.environments ?? memoryEnvironments(options.origins ?? [ORIGIN]),
      readNames: names.readNames,
      permissions:
        options.permissions ??
        (yield* withoutGuide("linux", fakeMac({ accessibility: false, screen: false }).system)),
      offByItself: (origin, problem) =>
        Queue.offer(notices, { origin, problem }).pipe(Effect.asVoid),
    });
    return { helper, auth, switches, names, notices };
  });

// Waits until the switches' state passes the check, from the change that made it so.
const stateWhere = (switches: DeviceSwitches, check: (status: DeviceStatus) => boolean) =>
  Effect.callback<DeviceStatus>((resume) => {
    if (check(switches.current())) {
      resume(Effect.succeed(switches.current()));
      return;
    }
    const stop = switches.subscribe(() => {
      if (!check(switches.current())) return;
      stop();
      resume(Effect.succeed(switches.current()));
    });
    return Effect.sync(stop);
  });

// The next change of the switches' state, from the moment of this call.
const nextChange = (switches: DeviceSwitches) => {
  const changed = new Promise<void>((resolve) => {
    const stop = switches.subscribe(() => {
      stop();
      resolve();
    });
  });
  return Effect.promise(() => changed);
};

const switchOf = (status: DeviceStatus, origin = ORIGIN): DeviceSwitchStatus | undefined =>
  status.switches.find((entry) => entry.origin === origin);
const phaseIs =
  (phase: string, origin = ORIGIN) =>
  (status: DeviceStatus) =>
    switchOf(status, origin)?.switch.phase === phase;

const startsOf = (helper: FakeHelper) =>
  helper.requests.flatMap((kind) => (kind.case === "startChannel" ? [kind.value] : []));
const stopsOf = (helper: FakeHelper) =>
  helper.requests.flatMap((kind) =>
    kind.case === "stopChannel" ? [kind.value.environmentId] : [],
  );

const needsHandOver = (retryAfterMs: number, reason = "expired"): Reply => ({
  case: "channelState",
  value: {
    environmentId: ORIGIN,
    state: {
      case: "needsHandOver",
      value: { reason, failedAttempts: 0, retryAfterMs: BigInt(retryAfterMs), httpStatus: 0 },
    },
  },
});
const refused = (reason: string, httpStatus = 0): Reply => ({
  case: "channelState",
  value: { environmentId: ORIGIN, state: { case: "refused", value: { reason, httpStatus } } },
});

describe("DeviceSwitches", () => {
  it.effect("signs in when the switch goes on without a session, then starts the channel", () =>
    Effect.gen(function* () {
      const { helper, auth, switches } = yield* setUp({ account: "signedOut" });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("signing-in"));
      assert.lengthOf(startsOf(helper), 0);
      yield* Queue.offer(auth.signIns, "ok");
      const status = yield* stateWhere(switches, phaseIs("channel"));
      assert.strictEqual(auth.calls.signIn, 1);
      assert.strictEqual(status.account, "signed-in");
      assert.deepStrictEqual(auth.handOverOrigins, [ORIGIN]);
      const [start] = startsOf(helper);
      assert.strictEqual(start?.environmentId, ORIGIN);
      // The Environment's name for the bar and the helper's state, not its address.
      assert.strictEqual(start?.environmentLabel, "Bob");
      assert.strictEqual(start?.attachUrl, `wss://${HOST}/.lazurio/computers/attach`);
      // The Environment lies in the app's tailnet: the channel goes through its proxy.
      assert.strictEqual(start?.proxy?.host, "127.0.0.1");
      assert.strictEqual(start?.proxy?.port, 41000);
      assert.deepStrictEqual(helper.handOvers, [handOverNumber(1)]);
      yield* helper.send({
        case: "channelState",
        value: { environmentId: ORIGIN, state: { case: "connected", value: {} } },
      });
      const connected = yield* stateWhere(
        switches,
        (current) => switchOf(current)?.channel.state === "connected",
      );
      assert.deepStrictEqual(switchOf(connected), {
        origin: ORIGIN,
        host: HOST,
        switch: { phase: "channel" },
        channel: { state: "connected" },
        // The click is the person's consent until they turn the switch off.
        consent: true,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the switch off on a Mac without its permissions, and asks nothing", () =>
    Effect.gen(function* () {
      const mac = fakeMac({ accessibility: true, screen: false });
      const permissions = yield* withoutGuide("darwin", mac.system);
      const { helper, auth, switches } = yield* setUp({ account: "signedOut", permissions });
      // Nothing shows before a click on a switch.
      assert.isUndefined(switches.current().permissions);
      yield* switches.setSwitch(ORIGIN, true);
      const status = switches.current();
      assert.deepStrictEqual(switchOf(status)?.switch, { phase: "off", problem: null });
      assert.deepStrictEqual(status.permissions, {
        accessibility: true,
        screen: false,
        screenAsked: "never",
        capture: "unchecked",
        guide: "steps",
      });
      // No sign-in, no hand-over, no channel.
      assert.strictEqual(auth.calls.signIn, 0);
      assert.deepStrictEqual(auth.handOverOrigins, []);
      assert.lengthOf(startsOf(helper), 0);
      // Allowed meanwhile: the window's block goes, and the switch stays off until the next click.
      mac.allowed.screen = true;
      yield* permissions.refresh;
      assert.isUndefined(switches.current().permissions);
      assert.deepStrictEqual(switchOf(switches.current())?.switch, { phase: "off", problem: null });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("signing-in"));
      assert.lengthOf(startsOf(helper), 0);
      yield* Queue.offer(auth.signIns, "ok");
      yield* stateWhere(switches, phaseIs("channel"));
      assert.strictEqual(auth.calls.signIn, 1);
      assert.deepStrictEqual(auth.handOverOrigins, [ORIGIN]);
      assert.lengthOf(startsOf(helper), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("turns the switch on on a Mac with both permissions", () =>
    Effect.gen(function* () {
      const mac = fakeMac({ accessibility: true, screen: true });
      const permissions = yield* withoutGuide("darwin", mac.system);
      const { helper, switches } = yield* setUp({ account: "signedIn", permissions });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      assert.isAbove(mac.reads.count, 0);
      assert.lengthOf(startsOf(helper), 1);
      assert.isUndefined(switches.current().permissions);
    }).pipe(Effect.scoped),
  );

  it.effect("reads no permission off macOS", () =>
    Effect.gen(function* () {
      const mac = fakeMac({ accessibility: false, screen: false });
      for (const platform of ["win32", "linux"]) {
        const permissions = yield* withoutGuide(platform, mac.system);
        const { helper, switches } = yield* setUp({ account: "signedIn", permissions });
        yield* switches.setSwitch(ORIGIN, true);
        yield* stateWhere(switches, phaseIs("channel"));
        assert.lengthOf(startsOf(helper), 1);
        assert.isUndefined(switches.current().permissions);
      }
      assert.strictEqual(mac.reads.count, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("connects directly to an Environment outside the app's tailnets", () =>
    Effect.gen(function* () {
      const { helper, switches } = yield* setUp({ account: "signedIn", origins: [OTHER] });
      yield* switches.setSwitch(OTHER, true);
      yield* stateWhere(switches, phaseIs("channel", OTHER));
      assert.isUndefined(startsOf(helper)[0]?.proxy);
    }).pipe(Effect.scoped),
  );

  it.effect("asks for a new hand-over after the helper's retry_after_ms", () =>
    Effect.gen(function* () {
      const { helper, auth, switches } = yield* setUp({ account: "signedIn" });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      yield* helper.send(needsHandOver(5000));
      yield* stateWhere(switches, phaseIs("retrying"));
      assert.deepStrictEqual(switchOf(switches.current())?.switch, {
        phase: "retrying",
        cause: "needs-hand-over",
      });
      yield* TestClock.adjust(Duration.millis(4999));
      assert.lengthOf(startsOf(helper), 1);
      yield* TestClock.adjust(Duration.millis(1));
      yield* stateWhere(
        switches,
        (status) => phaseIs("channel")(status) && startsOf(helper).length === 2,
      );
      assert.deepStrictEqual(helper.handOvers, [handOverNumber(1), handOverNumber(2)]);
      assert.deepStrictEqual(auth.handOverOrigins, [ORIGIN, ORIGIN]);
      assert.strictEqual(auth.calls.signIn, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("turns the switch off with the reason when the helper refuses the channel", () =>
    Effect.gen(function* () {
      const { helper, switches } = yield* setUp({ account: "signedIn" });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      // The problem carries the time it happened, by the app's clock.
      yield* TestClock.adjust(Duration.minutes(5));
      yield* helper.send(refused("agent_desktop_paired"));
      const status = yield* stateWhere(switches, phaseIs("off"));
      assert.deepStrictEqual(switchOf(status)?.switch, {
        phase: "off",
        problem: { from: "helper", reason: "agent_desktop_paired", httpStatus: 0 },
        at: Duration.toMillis(Duration.minutes(5)),
      });
      // As when the person turns it off: the helper forgets the channel.
      assert.deepStrictEqual(stopsOf(helper), [ORIGIN]);
      // Nothing starts again by itself.
      yield* TestClock.adjust(Duration.minutes(5));
      assert.lengthOf(startsOf(helper), 1);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    [404, "unknown-environment"],
    [403, "not-permitted"],
    [403, "not-member"],
    [409, "environment-state-conflict"],
  ] as const)(
    "turns the switch off when Lazurio Auth answers the hand-over with %i",
    ([status, reason]) =>
      Effect.gen(function* () {
        const { helper, auth, switches } = yield* setUp({ account: "signedIn" });
        auth.handOverAnswers.push(new HandOverError({ reason, status }));
        yield* switches.setSwitch(ORIGIN, true);
        const current = yield* stateWhere(switches, phaseIs("off"));
        assert.deepStrictEqual(switchOf(current)?.switch, {
          phase: "off",
          problem: { from: "auth", reason },
          at: 0,
        });
        assert.lengthOf(startsOf(helper), 0);
      }).pipe(Effect.scoped),
  );

  it.effect("tries again with a back-off when Lazurio Auth answers 503 or does not answer", () =>
    Effect.gen(function* () {
      const { helper, auth, switches } = yield* setUp({ account: "signedIn" });
      auth.handOverAnswers.push(
        new HandOverError({ reason: "unavailable", status: 503 }),
        new AuthUnreachableError({ operation: "hand-over" }),
      );
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("retrying"));
      assert.deepStrictEqual(switchOf(switches.current())?.switch, {
        phase: "retrying",
        cause: "auth-unavailable",
      });
      yield* TestClock.adjust(Duration.seconds(1));
      yield* stateWhere(switches, () => auth.handOverOrigins.length === 2);
      yield* stateWhere(switches, phaseIs("retrying"));
      // The second wait is twice as long.
      yield* TestClock.adjust(Duration.seconds(1));
      assert.lengthOf(auth.handOverOrigins, 2);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* stateWhere(switches, phaseIs("channel"));
      assert.lengthOf(auth.handOverOrigins, 3);
      assert.lengthOf(startsOf(helper), 1);
    }).pipe(Effect.scoped),
  );

  // The switch's log lines, as the app writes them, while `body` runs.
  const logsOf = <A, E, R>(body: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const lines: Array<string> = [];
      const logger = Logger.map(Logger.formatJson, (line) => {
        lines.push(line);
      });
      yield* body.pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "All"),
      );
      return (message: string) => lines.filter((line) => line.includes(message));
    });

  it.effect("logs an outage of Lazurio Auth once, and once more when the hand-over is back", () =>
    Effect.gen(function* () {
      const logged = yield* logsOf(
        Effect.gen(function* () {
          const { auth, switches } = yield* setUp({ account: "signedIn" });
          auth.handOverAnswers.push(
            new AuthUnreachableError({ operation: "refresh" }),
            new AuthUnreachableError({ operation: "refresh" }),
            new AuthUnreachableError({ operation: "refresh" }),
          );
          yield* switches.setSwitch(ORIGIN, true);
          yield* stateWhere(switches, phaseIs("retrying"));
          // The back-off's waits of 1, 2 and 4 seconds all pass within the minute.
          yield* TestClock.adjust(Duration.minutes(1));
          yield* stateWhere(switches, phaseIs("channel"));
          assert.lengthOf(auth.handOverOrigins, 4);
        }).pipe(Effect.scoped),
      );
      assert.lengthOf(logged("Agent Desktop got no hand-over"), 1);
      const back = logged("Agent Desktop got its hand-over again");
      assert.lengthOf(back, 1);
      assert.include(back[0], '"failedAttempts":3');
      assert.lengthOf(logged("still out of Agent Desktop's reach"), 0);
    }),
  );

  it.effect("notes once an hour that Lazurio Auth is still out of reach", () =>
    Effect.gen(function* () {
      const failures = 130;
      const logged = yield* logsOf(
        Effect.gen(function* () {
          const { auth, switches } = yield* setUp({ account: "signedIn" });
          auth.handOverAnswers.push(
            ...Array.from(
              { length: failures },
              () => new AuthUnreachableError({ operation: "refresh" }),
            ),
          );
          yield* switches.setSwitch(ORIGIN, true);
          yield* stateWhere(switches, phaseIs("retrying"));
          // The attempts come 1, 2, 4 … 32 seconds apart, then once a minute: the 66th comes an
          // hour after the first, the 126th an hour after that, and the 131st gets the hand-over.
          yield* TestClock.adjust(Duration.hours(3));
          yield* stateWhere(switches, phaseIs("channel"));
          assert.lengthOf(auth.handOverOrigins, failures + 1);
        }).pipe(Effect.scoped),
      );
      assert.lengthOf(logged("Agent Desktop got no hand-over"), 1);
      const notes = logged("Lazurio Auth still out of Agent Desktop's reach");
      assert.lengthOf(notes, 2, "after one hour and after two");
      assert.include(notes[0], '"attempts":66');
      assert.include(notes[1], '"attempts":126');
      assert.include(logged("got its hand-over again")[0], `"failedAttempts":${failures}`);
    }),
  );

  it.effect("starts a new outage after a hand-over, as on each night of a sleeping Mac", () =>
    Effect.gen(function* () {
      const logged = yield* logsOf(
        Effect.gen(function* () {
          const { helper, auth, switches } = yield* setUp({ account: "signedIn" });
          auth.handOverAnswers.push(
            new AuthUnreachableError({ operation: "refresh" }),
            new AuthUnreachableError({ operation: "refresh" }),
          );
          yield* switches.setSwitch(ORIGIN, true);
          yield* stateWhere(switches, phaseIs("retrying"));
          yield* TestClock.adjust(Duration.minutes(1));
          yield* stateWhere(switches, phaseIs("channel"));
          // The channel needs a new hand-over, and Lazurio Auth is out of reach again.
          auth.handOverAnswers.push(
            new AuthUnreachableError({ operation: "refresh" }),
            new AuthUnreachableError({ operation: "refresh" }),
            new AuthUnreachableError({ operation: "refresh" }),
          );
          yield* helper.send(needsHandOver(1000));
          yield* TestClock.adjust(Duration.minutes(1));
          yield* stateWhere(
            switches,
            (status) => phaseIs("channel")(status) && startsOf(helper).length === 2,
          );
          assert.lengthOf(auth.handOverOrigins, 7);
        }).pipe(Effect.scoped),
      );
      assert.lengthOf(logged("Agent Desktop got no hand-over"), 2, "one per outage");
      const back = logged("Agent Desktop got its hand-over again");
      assert.lengthOf(back, 2);
      assert.include(back[0], '"failedAttempts":2');
      assert.include(back[1], '"failedAttempts":3');
      // Each since its own first failure: at the start, and a minute later plus the second the
      // helper asked to wait before its new hand-over.
      assert.include(back[0], '"since":"1970-01-01T00:00:00.000Z"');
      assert.include(back[1], '"since":"1970-01-01T00:01:01.000Z"');
    }),
  );

  it.effect("still logs a different failure in the middle of an outage", () =>
    Effect.gen(function* () {
      const logged = yield* logsOf(
        Effect.gen(function* () {
          const { auth, switches } = yield* setUp({ account: "signedIn" });
          auth.handOverAnswers.push(
            new AuthUnreachableError({ operation: "refresh" }),
            new HandOverError({ reason: "unavailable", status: 503 }),
            new AuthUnreachableError({ operation: "refresh" }),
          );
          yield* switches.setSwitch(ORIGIN, true);
          yield* stateWhere(switches, phaseIs("retrying"));
          yield* TestClock.adjust(Duration.minutes(1));
          yield* stateWhere(switches, phaseIs("channel"));
          assert.lengthOf(auth.handOverOrigins, 4);
        }).pipe(Effect.scoped),
      );
      const failures = logged("Agent Desktop got no hand-over");
      assert.lengthOf(failures, 2, "the outage's first failure and the 503");
      assert.include(failures[1], "503");
      assert.include(logged("got its hand-over again")[0], '"failedAttempts":2');
    }),
  );

  it.effect("turns the switch off when the session ended while it was on", () =>
    Effect.gen(function* () {
      const { helper, auth, switches } = yield* setUp({ account: "signedIn" });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      // The 8 hours are over and Lazurio Auth refuses the refresh token.
      auth.handOverAnswers.push(new SignedOutError());
      yield* helper.send(needsHandOver(1000, "expired"));
      yield* stateWhere(switches, phaseIs("retrying"));
      yield* TestClock.adjust(Duration.seconds(1));
      const status = yield* stateWhere(switches, phaseIs("off"));
      assert.deepStrictEqual(switchOf(status)?.switch, {
        phase: "off",
        problem: { from: "auth", reason: "signed-out" },
        at: 1000,
      });
      assert.strictEqual(status.account, "signed-out");
      assert.strictEqual(auth.calls.signIn, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("signs in once when the session it kept is no longer valid at the switch's click", () =>
    Effect.gen(function* () {
      const { helper, auth, switches } = yield* setUp({ account: "signedIn" });
      auth.handOverAnswers.push(new SignedOutError());
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("signing-in"));
      yield* Queue.offer(auth.signIns, "ok");
      yield* stateWhere(switches, phaseIs("channel"));
      assert.strictEqual(auth.calls.signIn, 1);
      assert.lengthOf(startsOf(helper), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("turns the switch off when the sign-in does not finish", () =>
    Effect.gen(function* () {
      const { auth, switches } = yield* setUp({ account: "signedOut" });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("signing-in"));
      yield* Queue.offer(auth.signIns, new SignInError({ reason: "denied" }));
      const status = yield* stateWhere(switches, phaseIs("off"));
      assert.deepStrictEqual(switchOf(status)?.switch, {
        phase: "off",
        problem: { from: "auth", reason: "sign-in-failed" },
        at: 0,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("sends StopChannel when the person turns the switch off", () =>
    Effect.gen(function* () {
      const { helper, switches } = yield* setUp({ account: "signedIn" });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      yield* switches.setSwitch(ORIGIN, false);
      assert.deepStrictEqual(switchOf(switches.current()), {
        origin: ORIGIN,
        host: HOST,
        switch: { phase: "off", problem: null },
        channel: { state: "off" },
      });
      assert.deepStrictEqual(stopsOf(helper), [ORIGIN]);
      // A NeedsHandOver of the stopped channel asks for nothing.
      yield* helper.send(needsHandOver(1000));
      yield* TestClock.adjust(Duration.minutes(1));
      assert.lengthOf(startsOf(helper), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("names the signed-in account, and no one once signed out", () =>
    Effect.gen(function* () {
      const { auth, switches } = yield* setUp({ account: "signedIn" });
      assert.strictEqual(switches.current().accountName, "Bob Novák");
      yield* SubscriptionRef.set(auth.state, "signedOut");
      const status = yield* stateWhere(switches, (current) => current.account === "signed-out");
      assert.isUndefined(status.accountName);
    }).pipe(Effect.scoped),
  );

  it.effect("signs out and turns every switch off", () =>
    Effect.gen(function* () {
      const { helper, auth, switches } = yield* setUp({
        account: "signedIn",
        origins: [ORIGIN, OTHER],
      });
      yield* switches.setSwitch(ORIGIN, true);
      yield* switches.setSwitch(OTHER, true);
      yield* stateWhere(
        switches,
        (status) => phaseIs("channel")(status) && phaseIs("channel", OTHER)(status),
      );
      yield* switches.signOut;
      const status = switches.current();
      assert.strictEqual(auth.calls.signOut, 1);
      assert.deepStrictEqual(
        status.switches.map((entry) => entry.switch),
        [
          { phase: "off", problem: null },
          { phase: "off", problem: null },
        ],
      );
      assert.deepStrictEqual(stopsOf(helper).toSorted(), [ORIGIN, OTHER].toSorted());
      yield* stateWhere(switches, (current) => current.account === "signed-out");
    }).pipe(Effect.scoped),
  );

  it.effect("tells the window when the sign-out does not last past a restart", () =>
    Effect.gen(function* () {
      const { helper, auth, switches } = yield* setUp({ account: "signedIn" });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      auth.signOutAnswers.push("not-removed");
      const failure = yield* Effect.flip(switches.signOut);
      assert.strictEqual(failure.problem, "not-saved");
      // The switches are off and the channel stopped all the same.
      assert.deepStrictEqual(switches.current().switches[0]?.switch, {
        phase: "off",
        problem: null,
      });
      assert.deepStrictEqual(stopsOf(helper), [ORIGIN]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the hand-over out of every log and of the windows' state", () =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const capture = Logger.map(Logger.formatJson, (line) => {
        logs.push(line);
      });
      yield* Effect.gen(function* () {
        const { helper, switches } = yield* setUp({ account: "signedIn" });
        yield* switches.setSwitch(ORIGIN, true);
        yield* stateWhere(switches, phaseIs("channel"));
        yield* helper.send(needsHandOver(1000));
        yield* TestClock.adjust(Duration.seconds(1));
        yield* stateWhere(switches, () => startsOf(helper).length === 2);
        yield* helper.send(refused("hand_over_refused", 401));
        const status = yield* stateWhere(switches, phaseIs("off"));
        assert.deepStrictEqual(helper.handOvers, [handOverNumber(1), handOverNumber(2)]);
        // The app's copy of each hand-over's bytes is wiped once the helper took it.
        for (const start of startsOf(helper)) {
          assert.isTrue(start.handOver.every((byte) => byte === 0));
        }
        const written = [...logs, JSON.stringify(status)].join("\n");
        assert.isAbove(logs.length, 0);
        for (const handOver of helper.handOvers) assert.notInclude(written, handOver);
      }).pipe(
        Effect.scoped,
        Effect.provide(Logger.layer([capture])),
        Effect.provideService(References.MinimumLogLevel, "All"),
      );
    }),
  );

  it.effect("offers to add only the Environment the main window shows", () =>
    Effect.gen(function* () {
      const { switches } = yield* setUp({ account: "signedOut", origins: [] });
      assert.isNull(switches.current().addable);
      switches.pageShown("https://dashboard.lazurio.ai/orgs/example");
      assert.isNull(switches.current().addable);
      switches.pageShown(`${ORIGIN}/settings/tools`);
      assert.strictEqual(switches.current().addable, ORIGIN);
      const refusedAdd = yield* switches.addEnvironment(OTHER).pipe(Effect.flip);
      assert.strictEqual(refusedAdd.problem, "not-addable");
      yield* switches.addEnvironment(ORIGIN);
      const status = switches.current();
      assert.isNull(status.addable);
      assert.deepStrictEqual(status.switches, [
        {
          origin: ORIGIN,
          host: HOST,
          switch: { phase: "off", problem: null },
          channel: { state: "off" },
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads the Environment's names once it is added, and gives them to the helper", () =>
    Effect.gen(function* () {
      const { helper, switches, names } = yield* setUp({ account: "signedIn", origins: [] });
      switches.pageShown(`${ORIGIN}/settings/tools`);
      // Not listed yet: nothing to name.
      assert.deepStrictEqual(names.reads, []);
      yield* switches.addEnvironment(ORIGIN);
      // Added at once, with the name from its address until its Lazurio answers.
      assert.deepStrictEqual(switches.current().switches[0]?.origin, ORIGIN);
      assert.isUndefined(switches.current().switches[0]?.name);
      yield* Queue.offer(
        names.answers,
        Option.some({ name: "Bob Dvořák", organization: "Ukázková Organizace" }),
      );
      const named = yield* stateWhere(switches, (status) => switchOf(status)?.name !== undefined);
      assert.deepStrictEqual(names.reads, [ORIGIN]);
      assert.strictEqual(switchOf(named)?.name, "Bob Dvořák");
      assert.strictEqual(switchOf(named)?.organization, "Ukázková Organizace");
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      // The window shows the name; the helper's label, which another Environment's agent may
      // read in a tool error, stays the one from the address.
      assert.strictEqual(startsOf(helper)[0]?.environmentLabel, "Bob");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reads a listed Environment's names when the main window shows it, keeping the last on failure",
    () =>
      Effect.gen(function* () {
        const environments = memoryEnvironments([ORIGIN]);
        const { switches, names } = yield* setUp({ account: "signedIn", environments });
        switches.pageShown(`${ORIGIN}/`);
        yield* Queue.offer(names.answers, Option.some({ name: "Bob Dvořák" }));
        yield* stateWhere(switches, (status) => switchOf(status)?.name === "Bob Dvořák");
        // The same page again reads nothing; another page and back reads once more.
        switches.pageShown(`${ORIGIN}/settings/tools`);
        switches.pageShown("https://dashboard.lazurio.ai/");
        switches.pageShown(`${ORIGIN}/`);
        yield* Queue.offer(names.answers, Option.none());
        // The third read starts only once the second, which failed, has ended.
        switches.pageShown("https://dashboard.lazurio.ai/");
        switches.pageShown(`${ORIGIN}/`);
        for (let read = 0; read < 3; read += 1) yield* Queue.take(names.asked);
        assert.deepStrictEqual(names.reads, [ORIGIN, ORIGIN, ORIGIN]);
        assert.strictEqual(switchOf(switches.current())?.name, "Bob Dvořák");
        // A read for an Environment removed meanwhile keeps nothing.
        yield* switches.removeEnvironment(ORIGIN);
        const kept = nextChange(switches);
        yield* Queue.offer(names.answers, Option.some({ name: "Gone" }));
        yield* kept;
        assert.deepStrictEqual(environments.names(ORIGIN), {});
        assert.deepStrictEqual(switches.current().switches, []);
      }).pipe(Effect.scoped),
  );

  it.effect("removes an Environment and stops its channel first", () =>
    Effect.gen(function* () {
      const { helper, switches } = yield* setUp({ account: "signedIn" });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      yield* switches.removeEnvironment(ORIGIN);
      assert.deepStrictEqual(switches.current().switches, []);
      assert.deepStrictEqual(stopsOf(helper), [ORIGIN]);
      const refusedSwitch = yield* switches.setSwitch(ORIGIN, true).pipe(Effect.flip);
      assert.strictEqual(refusedSwitch.problem, "not-listed");
    }).pipe(Effect.scoped),
  );

  it.effect("turns a switch the person left on on again at the start, without a click", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const file = (yield* Path.Path).join(directory, "agent-desktop-environments.json");
      // The last run: both added, the person turned ORIGIN's switch on.
      const first = yield* DeviceEnvironments.open(file);
      yield* first.add(ORIGIN);
      yield* first.add(OTHER);
      yield* first.setLeftOn(ORIGIN, true);
      // The app starts again: ORIGIN's channel starts by itself, OTHER stays off.
      const { helper, switches, auth } = yield* setUp({
        account: "signedIn",
        environments: yield* DeviceEnvironments.open(file),
      });
      yield* stateWhere(switches, phaseIs("channel"));
      assert.deepStrictEqual(
        startsOf(helper).map((start) => start.environmentId),
        [ORIGIN],
      );
      assert.strictEqual(switchOf(switches.current(), OTHER)?.switch.phase, "off");
      assert.strictEqual(auth.calls.signIn, 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The helpers stop as for an install: the helper says its channel is off, its output ends, and
  // the service counts it as gone (DeviceService, endOnce), so no request reaches it any more.
  const helperStops = (helper: FakeHelper) =>
    Effect.gen(function* () {
      for (const start of startsOf(helper)) {
        yield* helper.send({
          case: "channelState",
          value: { environmentId: start.environmentId, state: { case: "off", value: {} } },
        });
      }
      yield* helper.die;
    });

  it.effect("says the switch went off when its helper ends while the app runs", () =>
    Effect.gen(function* () {
      const environments = memoryEnvironments([ORIGIN]);
      const { helper, switches, notices } = yield* setUp({ account: "signedIn", environments });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      yield* helperStops(helper);
      yield* TestClock.adjust(Duration.minutes(1));
      assert.deepStrictEqual(yield* Queue.take(notices), {
        origin: ORIGIN,
        problem: { from: "app", reason: "helper-unavailable" },
      });
      assert.isTrue(environments.leftOn(ORIGIN));
    }),
  );

  it.effect("stops every switch quietly when the app ends, and keeps the consent", () =>
    Effect.gen(function* () {
      const environments = memoryEnvironments([ORIGIN]);
      const { helper, switches, notices } = yield* setUp({ account: "signedIn", environments });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      // A quit or an install: the switches end first, then the helpers stop.
      yield* switches.appEnds;
      yield* helperStops(helper);
      yield* TestClock.adjust(Duration.minutes(1));
      assert.strictEqual(yield* Queue.size(notices), 0);
      assert.isTrue(environments.leftOn(ORIGIN), "on again at the next start");
    }),
  );

  it.effect("ends the consent when the person turns the switch off", () =>
    Effect.gen(function* () {
      const environments = memoryEnvironments([ORIGIN]);
      const { switches } = yield* setUp({ account: "signedIn", environments });
      yield* switches.setSwitch(ORIGIN, true);
      assert.isTrue(environments.leftOn(ORIGIN), "on until revoked");
      yield* stateWhere(switches, phaseIs("channel"));
      yield* switches.setSwitch(ORIGIN, false);
      assert.isFalse(environments.leftOn(ORIGIN), "off stays off at the next start");
    }),
  );

  it.effect("keeps the consent when Stop ends the agent's work", () =>
    Effect.gen(function* () {
      const environments = memoryEnvironments([ORIGIN]);
      const { switches } = yield* setUp({ account: "signedIn", environments });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      yield* switches.stop.pipe(Effect.ignore);
      assert.isTrue(environments.leftOn(ORIGIN));
    }),
  );

  it.effect("opens no sign-in for a switch left on, and says why it is off", () =>
    Effect.gen(function* () {
      const environments = memoryEnvironments([ORIGIN], [ORIGIN]);
      const { switches, auth, notices } = yield* setUp({ account: "signedOut", environments });
      assert.deepStrictEqual(yield* Queue.take(notices), {
        origin: ORIGIN,
        problem: { from: "auth", reason: "signed-out" },
      });
      const shown = switchOf(switches.current())?.switch;
      assert.deepStrictEqual(
        shown?.phase === "off" ? shown.problem : shown,
        { from: "auth", reason: "signed-out" },
        "the window says why",
      );
      assert.strictEqual(auth.calls.signIn, 0, "no browser opens at the start");
      // The consent stays: a sign-in later and the next start bring it back.
      assert.isTrue(environments.leftOn(ORIGIN));
    }),
  );

  it.effect("keeps a switch left on off on a Mac without its permissions, and says so", () =>
    Effect.gen(function* () {
      const environments = memoryEnvironments([ORIGIN], [ORIGIN]);
      const mac = fakeMac({ accessibility: true, screen: false });
      const { helper, switches, notices } = yield* setUp({
        account: "signedIn",
        environments,
        permissions: yield* withoutGuide("darwin", mac.system),
      });
      assert.deepStrictEqual(yield* Queue.take(notices), {
        origin: ORIGIN,
        problem: "permissions",
      });
      assert.isDefined(switches.current().permissions, "the window shows the permissions");
      assert.lengthOf(startsOf(helper), 0);
      assert.isTrue(environments.leftOn(ORIGIN));
    }),
  );

  it.effect("stops the channel when the consent cannot be saved as revoked, and says so", () =>
    Effect.gen(function* () {
      const environments = memoryEnvironments([ORIGIN], [], true);
      const { helper, switches } = yield* setUp({ account: "signedIn", environments });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      const off = yield* Effect.flip(switches.setSwitch(ORIGIN, false));
      assert.strictEqual(off.problem, "not-saved");
      assert.deepStrictEqual(stopsOf(helper), [ORIGIN], "the channel stopped anyway");
      assert.strictEqual(switchOf(switches.current())?.switch.phase, "off");
      // The window still shows the consent, so the person can try to revoke it again.
      assert.strictEqual(switchOf(switches.current())?.consent, true);
    }),
  );

  it.effect("fails the sign-out when a consent cannot be saved as revoked", () =>
    Effect.gen(function* () {
      const environments = memoryEnvironments([ORIGIN], [], true);
      const { helper, switches, auth } = yield* setUp({ account: "signedIn", environments });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      const out = yield* Effect.flip(switches.signOut);
      assert.strictEqual(out.problem, "not-saved");
      assert.deepStrictEqual(stopsOf(helper), [ORIGIN]);
      assert.strictEqual(auth.calls.signOut, 1, "the session still ends");
    }),
  );

  it.effect("shows a consent that outlasts a failed start, and revokes it without connecting", () =>
    Effect.gen(function* () {
      const environments = memoryEnvironments([ORIGIN], [ORIGIN]);
      const { helper, switches, notices } = yield* setUp({ account: "signedOut", environments });
      yield* Queue.take(notices);
      const shown = switchOf(switches.current());
      assert.strictEqual(shown?.switch.phase, "off");
      assert.strictEqual(shown?.consent, true, "on until revoked, though off now");
      // The person's click on the switch that shows on revokes it: no sign-in, no channel.
      yield* switches.setSwitch(ORIGIN, false);
      assert.isUndefined(switchOf(switches.current())?.consent);
      assert.isFalse(environments.leftOn(ORIGIN));
      assert.lengthOf(startsOf(helper), 0);
    }),
  );

  it.effect("says so for each switch left on when the Device helper does not start", () =>
    Effect.gen(function* () {
      const environments = memoryEnvironments([ORIGIN, OTHER], [ORIGIN]);
      const { notices } = yield* setUp({ account: "signedIn", environments, helperFails: true });
      assert.deepStrictEqual(yield* Queue.take(notices), {
        origin: ORIGIN,
        problem: { from: "app", reason: "helper-unavailable" },
      });
      assert.isTrue(environments.leftOn(ORIGIN), "the consent stays");
    }),
  );

  it.effect("starts with every switch off and the saved Environments of the last run", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const file = (yield* Path.Path).join(directory, "agent-desktop-environments.json");
      const first = yield* DeviceEnvironments.open(file);
      yield* first.add(ORIGIN);
      yield* first.add(OTHER);
      // The app starts again.
      const { helper, switches } = yield* setUp({
        account: "signedIn",
        environments: yield* DeviceEnvironments.open(file),
      });
      assert.deepStrictEqual(
        switches.current().switches.map((entry) => [entry.origin, entry.switch]),
        [
          [ORIGIN, { phase: "off", problem: null }],
          [OTHER, { phase: "off", problem: null }],
        ],
      );
      assert.lengthOf(startsOf(helper), 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

// Every phase a switch showed, with how often the app had shut the helper down by then.
const recordPhases = (switches: DeviceSwitches, helper: FakeHelper, origin = ORIGIN) => {
  const seen: Array<{ readonly phase: string; readonly shutdowns: number }> = [];
  const record = () => {
    const phase = switchOf(switches.current(), origin)?.switch.phase ?? "gone";
    if (seen.at(-1)?.phase !== phase) seen.push({ phase, shutdowns: helper.shutdown.count });
  };
  record();
  switches.subscribe(record);
  return seen;
};

type StopFailure = "no-answer" | "refused" | "interrupted";
type PersonAction = "switch-off" | "remove" | "sign-out";

// The helper does not confirm StopChannel: it does not answer, refuses, or the wait is interrupted.
const failStop = (helper: FakeHelper, failure: StopFailure) =>
  helper.answers.unshift((kind) =>
    kind.case !== "stopChannel"
      ? undefined
      : failure === "refused"
        ? { case: "failure", value: { code: "internal", message: "could not stop" } }
        : failure,
  );

const act = (switches: DeviceSwitches, action: PersonAction) =>
  action === "switch-off"
    ? switches.setSwitch(ORIGIN, false)
    : action === "remove"
      ? switches.removeEnvironment(ORIGIN)
      : switches.signOut;

// Runs the person's action while StopChannel fails, past the app's wait for its confirmation.
const actWhileStopFails = (
  setUpDone: Effect.Success<ReturnType<typeof setUp>>,
  action: PersonAction,
  failure: StopFailure,
) =>
  Effect.gen(function* () {
    const { helper, switches } = setUpDone;
    failStop(helper, failure);
    const acting = yield* act(switches, action).pipe(Effect.result, Effect.forkChild);
    yield* stateWhere(switches, phaseIs("stopping"));
    // The switch is not off while the helper has not confirmed.
    assert.deepStrictEqual(switchOf(switches.current())?.switch, { phase: "stopping" });
    if (failure === "no-answer") yield* TestClock.adjust(Duration.seconds(5));
    return yield* Fiber.join(acting);
  });

const STOP_NOT_CONFIRMED = { from: "app", reason: "stop-not-confirmed" } as const;

describe("DeviceSwitches when the helper does not confirm a channel's stop", () => {
  it.effect("shows Stopping until the helper confirms, then Off", () =>
    Effect.gen(function* () {
      const { helper, switches } = yield* setUp({ account: "signedIn" });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      const seen = recordPhases(switches, helper);
      yield* switches.setSwitch(ORIGIN, false);
      assert.deepStrictEqual(
        seen.map((entry) => entry.phase),
        ["channel", "stopping", "off"],
      );
      assert.strictEqual(helper.shutdown.count, 0);
    }).pipe(Effect.scoped),
  );

  it.effect.each(
    (["switch-off", "remove", "sign-out"] as const).flatMap((action) =>
      (["no-answer", "refused", "interrupted"] as const).map(
        (failure) => [action, failure] as const,
      ),
    ),
  )(
    "%s: ends the helper when StopChannel gets %s, and says Off only after its confirmed end",
    ([action, failure]) =>
      Effect.gen(function* () {
        const setUpDone = yield* setUp({ account: "signedIn", origins: [ORIGIN, OTHER] });
        const { helper, auth, switches } = setUpDone;
        yield* switches.setSwitch(ORIGIN, true);
        yield* switches.setSwitch(OTHER, true);
        yield* stateWhere(
          switches,
          (status) => phaseIs("channel")(status) && phaseIs("channel", OTHER)(status),
        );
        const seen = recordPhases(switches, helper);
        const outcome = yield* actWhileStopFails(setUpDone, action, failure);

        // The helper was shut down once, and nothing said Off before that.
        assert.strictEqual(helper.shutdown.count, 1);
        for (const entry of seen) {
          if (entry.phase === "off") assert.isAtLeast(entry.shutdowns, 1);
        }
        const status = switches.current();
        // Its end is confirmed: no channel and no agent, and the helper cannot be reached any more.
        assert.strictEqual(status.state, "lost");
        assert.isNull(status.agent);
        for (const origin of [ORIGIN, OTHER]) {
          assert.deepStrictEqual(switchOf(status, origin)?.switch, {
            phase: "off",
            problem: STOP_NOT_CONFIRMED,
            // The fail-safe ends the helper once the stop went unconfirmed: its time.
            at: failure === "no-answer" ? 5000 : 0,
          });
        }
        const starts = startsOf(helper).length;
        yield* TestClock.adjust(Duration.minutes(5));
        assert.lengthOf(startsOf(helper), starts);

        switch (action) {
          case "switch-off":
            // The switch is truly off now, and the window says why.
            assert.isTrue(outcome._tag === "Success");
            break;
          case "remove":
            // The Environment stays listed: its channel's stop was not confirmed.
            assert.isTrue(outcome._tag === "Failure");
            if (outcome._tag === "Failure") {
              assert.strictEqual(outcome.failure.problem, "stop-not-confirmed");
            }
            assert.isDefined(switchOf(status, ORIGIN));
            break;
          case "sign-out":
            // The session is gone either way; the sign-out still says the stop failed.
            assert.strictEqual(auth.calls.signOut, 1);
            assert.strictEqual(status.account, "signed-out");
            assert.isTrue(outcome._tag === "Failure");
            if (outcome._tag === "Failure") {
              assert.strictEqual(outcome.failure.problem, "stop-not-confirmed");
            }
            break;
        }
      }).pipe(Effect.scoped),
  );

  it.effect.each(
    (["switch-off", "remove", "sign-out"] as const).flatMap((action) =>
      (["does-not-exit", "no-device-stopped"] as const).map((mode) => [action, mode] as const),
    ),
  )("%s: never says Off when the helper's end is not confirmed (%s)", ([action, mode]) =>
    Effect.gen(function* () {
      const setUpDone = yield* setUp({ account: "signedIn" });
      const { helper, switches } = setUpDone;
      helper.shutdown.mode = mode;
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      const seen = recordPhases(switches, helper);
      const outcome = yield* actWhileStopFails(setUpDone, action, "no-answer");
      assert.notInclude(
        seen.map((entry) => entry.phase),
        "off",
      );
      const status = switches.current();
      assert.strictEqual(status.state, "lost");
      assert.strictEqual(status.agent, "unknown");
      assert.deepStrictEqual(switchOf(status)?.switch, { phase: "unknown" });
      assert.isTrue(outcome._tag === "Failure");
      if (outcome._tag === "Failure") {
        assert.strictEqual(outcome.failure.problem, "stop-not-confirmed");
      }
      // Nothing turns on any more.
      const refusedOn = yield* switches.setSwitch(ORIGIN, true).pipe(Effect.flip);
      assert.strictEqual(refusedOn.problem, "unavailable");
    }).pipe(Effect.scoped),
  );

  it.effect("ends the helper when a refusal's StopChannel is not confirmed", () =>
    Effect.gen(function* () {
      const { helper, switches } = yield* setUp({ account: "signedIn" });
      yield* switches.setSwitch(ORIGIN, true);
      yield* stateWhere(switches, phaseIs("channel"));
      failStop(helper, "refused");
      const seen = recordPhases(switches, helper);
      yield* helper.send(refused("not_permitted", 403));
      const status = yield* stateWhere(switches, phaseIs("off"));
      assert.strictEqual(helper.shutdown.count, 1);
      assert.deepStrictEqual(
        seen.map((entry) => entry.phase),
        ["channel", "stopping", "off"],
      );
      assert.deepStrictEqual(switchOf(status)?.switch, {
        phase: "off",
        problem: STOP_NOT_CONFIRMED,
        at: 0,
      });
    }).pipe(Effect.scoped),
  );
});

describe("DeviceSwitches without a Device helper", () => {
  it.effect("shows the saved Environments, the consent and the account, and revokes them", () =>
    Effect.gen(function* () {
      const environments = memoryEnvironments([ORIGIN, OTHER], [ORIGIN, OTHER]);
      const auth = yield* fakeAuth("signedIn");
      const switches = yield* withoutDevice({ state: "failed", auth: auth.shape, environments });
      const shown = switches.current();
      assert.strictEqual(shown.state, "failed");
      assert.strictEqual(shown.account, "signed-in");
      assert.deepStrictEqual(switchOf(shown), {
        origin: ORIGIN,
        host: HOST,
        switch: { phase: "off", problem: { from: "app", reason: "helper-unavailable" } },
        channel: { state: "off" },
        consent: true,
      });
      // On needs the helper; off revokes the consent with nothing else.
      assert.strictEqual(
        (yield* Effect.flip(switches.setSwitch(ORIGIN, true))).problem,
        "unavailable",
      );
      yield* switches.setSwitch(ORIGIN, false);
      assert.isFalse(environments.leftOn(ORIGIN));
      assert.isUndefined(switchOf(switches.current())?.consent);
      // Signing out revokes every consent and ends the session.
      yield* switches.signOut;
      assert.isFalse(environments.leftOn(OTHER));
      assert.strictEqual(auth.calls.signOut, 1);
      assert.strictEqual(switches.current().account, "signed-out");
      // An Environment can be removed too.
      yield* switches.removeEnvironment(OTHER);
      assert.deepStrictEqual(environments.origins(), [ORIGIN]);
    }).pipe(Effect.scoped),
  );

  it.effect("fails the sign-out when a consent cannot be saved as revoked", () =>
    Effect.gen(function* () {
      const environments = memoryEnvironments([ORIGIN], [ORIGIN], true);
      const auth = yield* fakeAuth("signedIn");
      const switches = yield* withoutDevice({ state: "absent", auth: auth.shape, environments });
      assert.strictEqual((yield* Effect.flip(switches.signOut)).problem, "not-saved");
      assert.strictEqual(auth.calls.signOut, 1, "the session still ends");
    }).pipe(Effect.scoped),
  );
});
