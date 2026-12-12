import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Base64 } from "effect/encoding";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

// The release's step "Developer ID certificate" (developer-id-certificate.sh) on self-signed
// certificates made at each run (developer-id-certificate.fixtures.sh), never a real identity.

const TEAM = "ABCDE12345";
const PASSWORD = "fixture pass";
const SEALED = ["developer-id.p12", "developer-id.pass"];

const run = Effect.fn("run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, [...args], { env: { ...env }, extendEnv: true, stderr: "ignore" }),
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

// Makes the fixtures in a folder of their own and runs the step on one of them, as the release
// does: the .p12 in base64 and the password from the Environment's secrets.
const step = Effect.fn("step")(function* (secrets: {
  readonly fixture?: string;
  readonly link?: string;
  readonly password?: string;
  readonly team?: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fixtures = yield* fileSystem.makeTempDirectoryScoped();
  const out = yield* fileSystem.makeTempDirectoryScoped();
  const made = yield* run("bash", [
    path.join(import.meta.dirname, "developer-id-certificate.fixtures.sh"),
    "openssl",
    fixtures,
  ]);
  assert.strictEqual(made.exitCode, 0, made.stdout);
  const link =
    secrets.link ??
    Base64.encode(
      yield* fileSystem.readFile(path.join(fixtures, `${secrets.fixture ?? "modern"}.p12`)),
    );
  const result = yield* run(
    "bash",
    [path.join(import.meta.dirname, "developer-id-certificate.sh"), "openssl", out],
    {
      CSC_LINK: link,
      CSC_KEY_PASSWORD: secrets.password ?? PASSWORD,
      APPLE_TEAM_ID: secrets.team ?? TEAM,
    },
  );
  const left = [...(yield* fileSystem.readDirectory(out))].toSorted();
  return { ...result, out, left };
});

describe("the release's Developer ID certificate step", () => {
  it.effect.each([
    { case: "sealed the OpenSSL 3 way", fixture: "modern" },
    { case: "sealed the legacy way", fixture: "legacy" },
  ])("opens a Developer ID Application of the team $case, and seals it for macOS", ({ fixture }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const result = yield* step({ fixture });
      assert.strictEqual(result.exitCode, 0, result.stdout);
      assert.include(result.stdout, `Developer ID Application of team ${TEAM}, valid until`);
      assert.notInclude(result.stdout, "::warning::");
      // Nothing but the sealed certificate and its password of this run stays.
      assert.deepStrictEqual(result.left, SEALED);
      const sealed = path.join(result.out, "developer-id.p12");
      const pass = `file:${path.join(result.out, "developer-id.pass")}`;
      // Sealed the legacy way, as `security import` takes it: OpenSSL 3 opens it only so.
      const legacy = yield* run("openssl", [
        "pkcs12",
        "-in",
        sealed,
        "-passin",
        pass,
        "-noout",
        "-legacy",
      ]);
      assert.strictEqual(legacy.exitCode, 0);
      const modern = yield* run("openssl", ["pkcs12", "-in", sealed, "-passin", pass, "-noout"]);
      assert.notStrictEqual(modern.exitCode, 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("signs with a certificate that expires within 30 days, and warns to renew it", () =>
    Effect.gen(function* () {
      const result = yield* step({ fixture: "expiring" });
      assert.strictEqual(result.exitCode, 0, result.stdout);
      assert.include(result.stdout, "::warning::the Developer ID certificate expires on");
      assert.deepStrictEqual(result.left, SEALED);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      case: "a password that does not open it",
      secrets: { password: "another pass" },
      error: "CSC_KEY_PASSWORD does not open the certificate",
    },
    {
      case: "the password with a line end",
      secrets: { password: `${PASSWORD}\n` },
      error: "opens the certificate only without its spaces or line ends",
    },
    {
      case: "a certificate of another team",
      secrets: { fixture: "other-team" },
      error: "belongs to another team than APPLE_TEAM_ID",
    },
    {
      case: "a certificate that is no Developer ID Application",
      secrets: { fixture: "not-developer-id" },
      error: "is not a Developer ID Application",
    },
    {
      case: "a certificate that expired",
      secrets: { fixture: "expired" },
      error: "the Developer ID certificate expired on Jan  2 00:00:00 2020 GMT",
    },
    { case: "no certificate", secrets: { link: "" }, error: "CSC_LINK is empty" },
    { case: "no password", secrets: { password: "" }, error: "CSC_KEY_PASSWORD is empty" },
    { case: "no team", secrets: { team: "" }, error: "APPLE_TEAM_ID is empty" },
    {
      case: "a certificate that is no .p12",
      secrets: { link: "bm90IGEgcDEy" },
      error: "CSC_KEY_PASSWORD does not open the certificate",
    },
  ])("fails with $case, says why, and leaves nothing", ({ secrets, error }) =>
    Effect.gen(function* () {
      const result = yield* step(secrets);
      assert.strictEqual(result.exitCode, 1, result.stdout);
      assert.match(result.stdout, /^::error::/mu);
      assert.include(result.stdout, error);
      assert.deepStrictEqual(result.left, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
