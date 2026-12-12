import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

// The release's step "Signing identities" on a Mac (mac-developer-id-required.sh): whether a channel
// that signs stops without the whole Developer ID.

const COMPLETE =
  "CSC_LINK=true CSC_KEY_PASSWORD=true APPLE_API_KEY_P8=true APPLE_API_KEY_ID=true APPLE_API_ISSUER=true APPLE_TEAM_ID=true";
const PARTIAL =
  "CSC_LINK=false CSC_KEY_PASSWORD=true APPLE_API_KEY_P8=true APPLE_API_KEY_ID=true APPLE_API_ISSUER=true APPLE_TEAM_ID=false";

const required = Effect.fn("required")(function* (env: {
  readonly MAC_NAMES: string;
  readonly SIGNED_CHANNELS: string;
  readonly CHANNEL: string;
}) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("bash", [path.join(import.meta.dirname, "mac-developer-id-required.sh")], {
      env: { ...env },
      extendEnv: true,
      stderr: "ignore",
    }),
  );
  const [stdout, exitCode] = yield* Effect.all(
    [
      child.stdout.pipe(
        Stream.decodeText(),
        Stream.runFold(
          () => "",
          (text, chunk) => text + chunk,
        ),
      ),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );
  return { stdout, exitCode };
}, Effect.scoped);

describe("a Mac release without the whole Developer ID", () => {
  it.effect.each([
    {
      case: "while LAZURIO_APP_SIGNED_CHANNELS is unset",
      env: { MAC_NAMES: PARTIAL, SIGNED_CHANNELS: "", CHANNEL: "nightly" },
    },
    {
      case: "of a channel the variable leaves out",
      env: { MAC_NAMES: PARTIAL, SIGNED_CHANNELS: "stable", CHANNEL: "nightly" },
    },
    {
      case: "of a channel whose name only starts the variable's",
      env: { MAC_NAMES: PARTIAL, SIGNED_CHANNELS: "nightly-test stable", CHANNEL: "nightly" },
    },
    {
      // The job's Environment is then lazurio-app-unsigned, as contains finds no " nightly ".
      case: "of channels written with a comma",
      env: { MAC_NAMES: PARTIAL, SIGNED_CHANNELS: "nightly,stable", CHANNEL: "nightly" },
    },
  ])("builds ad hoc as before, $case", ({ env }) =>
    Effect.gen(function* () {
      const result = yield* required(env);
      assert.strictEqual(result.exitCode, 0, result.stdout);
      assert.notInclude(result.stdout, "::error::");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { case: "in capitals", channels: "NIGHTLY" },
    { case: "capitalized among others", channels: "Stable Nightly" },
  ])(
    "stops a channel the variable names $case, as GitHub's contains ignores case",
    ({ channels }) =>
      Effect.gen(function* () {
        const result = yield* required({
          MAC_NAMES: PARTIAL,
          SIGNED_CHANNELS: channels,
          CHANNEL: "nightly",
        });
        assert.strictEqual(result.exitCode, 1, result.stdout);
        assert.include(result.stdout, "::error::");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stops a channel the variable names, and says what is missing", () =>
    Effect.gen(function* () {
      const result = yield* required({
        MAC_NAMES: PARTIAL,
        SIGNED_CHANNELS: "nightly stable",
        CHANNEL: "nightly",
      });
      assert.strictEqual(result.exitCode, 1);
      assert.include(
        result.stdout,
        "::error::LAZURIO_APP_SIGNED_CHANNELS has the channel nightly sign, and the Environment lacks CSC_LINK APPLE_TEAM_ID of the Developer ID",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("lets a channel the variable names sign with the whole Developer ID", () =>
    Effect.gen(function* () {
      const result = yield* required({
        MAC_NAMES: COMPLETE,
        SIGNED_CHANNELS: "nightly stable",
        CHANNEL: "stable",
      });
      assert.strictEqual(result.exitCode, 0, result.stdout);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
