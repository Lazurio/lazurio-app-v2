import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  VALID,
  publisherMatches,
  readListing,
  readUpdateConfig,
  requiredWindowsFiles,
  signatureProblems,
  signedFilesFrom,
  updateConfigProblems,
  type ListedFile,
  type SignedFile,
} from "./windows-signature.ts";

// Synthetic data only: a made-up publisher, no real certificate.
const PUBLISHER = "Example Signer s.r.o.";
const SUBJECT = "CN=Example Signer s.r.o., O=Example Signer s.r.o., L=Praha, C=CZ";
const VERSION = "1.0.0-nightly.20261213.1";
const NOT_SIGNED = 2;
const HASH_MISMATCH = 1;
const FEED = { owner: "Example", repo: "example-app" };
// Written out apart from requiredWindowsFiles, so a file it drops fails here.
const SEVEN = [
  `release/Lazurio-App-Setup-${VERSION}.exe`,
  "installed/Lazurio App.exe",
  "installed/Uninstall Lazurio App.exe",
  "installed/resources/elevate.exe",
  "installed/resources/helpers/lazurio-tailnet.exe",
  "installed/resources/helpers/lazurio-device.exe",
  "installed/resources/helpers/agent-desktop.exe",
];

const signed = (path: string, subject: string = SUBJECT): SignedFile => ({
  path,
  status: VALID,
  subject,
  timestamped: true,
});
const allSigned = (): Array<SignedFile> => SEVEN.map((path) => signed(path));

describe("publisherMatches, as electron-updater 6.8.9 compares a signer", () => {
  it("matches a plain name against the subject's CN only", () => {
    assert.isTrue(publisherMatches(PUBLISHER, SUBJECT));
    assert.isFalse(publisherMatches("Example Signer", SUBJECT));
    assert.isFalse(publisherMatches("Example Signer s.r.o", SUBJECT));
  });

  it("matches a distinguished name on every key it names", () => {
    assert.isTrue(publisherMatches("CN=Example Signer s.r.o., C=CZ", SUBJECT));
    assert.isFalse(publisherMatches("CN=Example Signer s.r.o., C=SK", SUBJECT));
    assert.isFalse(publisherMatches("CN=Example Signer s.r.o., OU=Desktop", SUBJECT));
  });
});

describe("requiredWindowsFiles", () => {
  it("names exactly the installer and, as installed, the app, uninstaller, elevate.exe, helpers and engine", () => {
    assert.deepStrictEqual([...requiredWindowsFiles(VERSION)], SEVEN);
  });
});

describe("signatureProblems", () => {
  const check = (files: ReadonlyArray<SignedFile>) =>
    signatureProblems({
      expectedPublisher: PUBLISHER,
      required: requiredWindowsFiles(VERSION),
      files,
    });

  it("passes when every required file is validly signed and timestamped by the publisher", () => {
    assert.deepStrictEqual(check(allSigned()), []);
  });

  it("stops on each missing file alone", () => {
    for (const path of SEVEN) {
      const files = allSigned().filter((file) => file.path !== path);
      assert.deepStrictEqual(check(files), [`missing: ${path}`]);
    }
  });

  it("finds a required file whatever its case, as Windows does", () => {
    const files = allSigned().map((file) => signed(file.path.toUpperCase()));
    assert.deepStrictEqual(check(files), []);
  });

  it("stops on a valid signature without a subject", () => {
    const files = allSigned().map((file) =>
      file.path === "installed/Lazurio App.exe"
        ? { path: file.path, status: VALID, subject: null, timestamped: true }
        : file,
    );
    assert.deepStrictEqual(check(files), [
      "signed by another publisher: installed/Lazurio App.exe",
    ]);
  });

  it("stops on an unset or blank publisher, an incomplete set-up", () => {
    for (const expectedPublisher of [undefined, "", "   "]) {
      assert.include(
        signatureProblems({
          expectedPublisher,
          required: requiredWindowsFiles(VERSION),
          files: allSigned(),
        }),
        "the expected publisher (AZURE_SIGNING_PUBLISHER) is not set",
      );
    }
  });

  it("stops on another publisher", () => {
    const files = allSigned().map((file) =>
      file.path.endsWith("lazurio-device.exe") ? signed(file.path, "CN=Someone Else, C=CZ") : file,
    );
    assert.deepStrictEqual(check(files), [
      "signed by another publisher: installed/resources/helpers/lazurio-device.exe",
    ]);
  });

  it("stops on a signature without a timestamp", () => {
    const unstamped: SignedFile = {
      path: "installed/resources/elevate.exe",
      status: VALID,
      subject: SUBJECT,
      timestamped: false,
    };
    const files = allSigned().map((file) => (file.path === unstamped.path ? unstamped : file));
    assert.deepStrictEqual(check(files), [
      "signed without a timestamp: installed/resources/elevate.exe",
    ]);
  });

  it("stops on an invalid or missing signature, also on an exe nobody listed", () => {
    const files = [
      ...allSigned().map((file) =>
        file.path === "installed/Lazurio App.exe"
          ? { path: file.path, status: HASH_MISMATCH, subject: file.subject, timestamped: true }
          : file,
      ),
      { path: "installed/unexpected.exe", status: NOT_SIGNED, subject: null, timestamped: false },
    ];
    assert.deepStrictEqual(check(files), [
      `not validly signed (status ${HASH_MISMATCH}): installed/Lazurio App.exe`,
      `not validly signed (status ${NOT_SIGNED}): installed/unexpected.exe`,
    ]);
  });

  it("stops when no file is named as required", () => {
    assert.include(
      signatureProblems({ expectedPublisher: PUBLISHER, required: [], files: allSigned() }),
      "no file is named as required",
    );
  });
});

describe("updateConfigProblems", () => {
  const config = (extra: Readonly<Record<string, unknown>>) => ({
    provider: "github",
    owner: FEED.owner,
    repo: FEED.repo,
    updaterCacheDirName: "example-app-updater",
    ...extra,
  });
  const check = (value: unknown, expectedPublisher: string | undefined = PUBLISHER) =>
    updateConfigProblems({ expectedPublisher, feed: FEED, config: value });

  it("passes when exactly the expected publisher is named for the expected feed", () => {
    assert.deepStrictEqual(check(config({ publisherName: [PUBLISHER] })), []);
  });

  it("stops when no publisher is named, so updates would go unverified", () => {
    assert.deepStrictEqual(check(config({})), [
      "app-update.yml names no publisher, so updates would not be verified",
    ]);
  });

  it("stops on another publisher, a second one, none listed, a non-string or a plain string", () => {
    for (const publisherName of [
      ["Someone Else"],
      [PUBLISHER, "Someone Else"],
      [],
      [42],
      PUBLISHER,
    ]) {
      assert.deepStrictEqual(check(config({ publisherName })), [
        "app-update.yml names another publisher than the expected one",
      ]);
    }
  });

  it("passes Alpha's real shape, which leaves host and protocol out", () => {
    const alpha = {
      owner: "Lazurio",
      repo: "lazurio-app",
      provider: "github",
      channel: "nightly",
      publisherName: [PUBLISHER],
      updaterCacheDirName: "lazurio-app-updater",
    };
    assert.deepStrictEqual(
      updateConfigProblems({
        expectedPublisher: PUBLISHER,
        feed: { owner: "Lazurio", repo: "lazurio-app" },
        config: alpha,
      }),
      [],
    );
    assert.deepStrictEqual(
      check(config({ host: "github.com", protocol: "https", publisherName: [PUBLISHER] })),
      [],
    );
  });

  it("stops on another host with the right publisher, provider, owner and repo", () => {
    assert.deepStrictEqual(check(config({ host: "example.invalid", publisherName: [PUBLISHER] })), [
      "app-update.yml host is not github.com",
    ]);
  });

  it("stops on another protocol with the right publisher, provider, owner and repo", () => {
    assert.deepStrictEqual(check(config({ protocol: "http", publisherName: [PUBLISHER] })), [
      "app-update.yml protocol is not https",
    ]);
  });

  it("stops on a token or a private feed", () => {
    for (const extra of [{ token: "synthetic" }, { private: true }]) {
      assert.deepStrictEqual(check(config({ ...extra, publisherName: [PUBLISHER] })), [
        "app-update.yml names a token or a private feed",
      ]);
    }
  });

  it("stops on another provider, owner or repo, one at a time", () => {
    const cases: ReadonlyArray<readonly [Readonly<Record<string, unknown>>, string]> = [
      [{ provider: "generic" }, "app-update.yml provider is not github"],
      [{ owner: "Other" }, "app-update.yml owner is not Example"],
      [{ repo: "other-app" }, "app-update.yml repo is not example-app"],
    ];
    for (const [extra, problem] of cases) {
      assert.deepStrictEqual(check(config({ ...extra, publisherName: [PUBLISHER] })), [problem]);
    }
  });

  it("stops on an unset publisher or a file without settings", () => {
    assert.deepStrictEqual(check(config({ publisherName: [PUBLISHER] }), " "), [
      "the expected publisher (AZURE_SIGNING_PUBLISHER) is not set",
    ]);
    for (const value of [null, "text", []]) {
      assert.deepStrictEqual(check(value), ["app-update.yml holds no settings"]);
    }
  });
});

describe("readListing", () => {
  const ENTRY = {
    Path: "C:\\a\\release\\Setup.exe",
    Status: 0,
    Subject: SUBJECT,
    Timestamped: true,
  };

  it.effect("reads an array, a single object and a byte order mark", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* readListing(JSON.stringify([ENTRY, ENTRY])), [ENTRY, ENTRY]);
      assert.deepStrictEqual(yield* readListing(JSON.stringify(ENTRY)), ENTRY);
      assert.deepStrictEqual(yield* readListing(`\uFEFF${JSON.stringify(ENTRY)}`), ENTRY);
    }),
  );

  it.effect("refuses wrong types and a missing field", () =>
    Effect.gen(function* () {
      const { Timestamped: _, ...withoutTimestamp } = ENTRY;
      for (const bad of [
        { ...ENTRY, Status: "Valid" },
        { ...ENTRY, Timestamped: "yes" },
        withoutTimestamp,
        "not json",
      ]) {
        const text = typeof bad === "string" ? bad : JSON.stringify(bad);
        const result = yield* Effect.exit(readListing(text));
        assert.isTrue(result._tag === "Failure", text);
      }
    }),
  );
});

describe("signedFilesFrom", () => {
  const FOLDERS = {
    release: "C:\\a\\release",
    installed: "C:\\Users\\runneradmin\\AppData\\Local\\Programs\\lazurio-app\\",
  };
  const listed = (path: string): ListedFile => ({
    Path: path,
    Status: 0,
    Subject: SUBJECT,
    Timestamped: true,
  });

  it("names files under each folder, whatever the case of the folder", () => {
    const result = signedFilesFrom(
      [
        listed(`C:\\a\\release\\Lazurio-App-Setup-${VERSION}.exe`),
        listed("c:\\users\\RUNNERADMIN\\AppData\\Local\\Programs\\lazurio-app\\Lazurio App.exe"),
      ],
      FOLDERS,
    );
    assert.deepStrictEqual(result.problems, []);
    assert.deepStrictEqual(
      result.files.map((file) => file.path),
      [`release/Lazurio-App-Setup-${VERSION}.exe`, "installed/Lazurio App.exe"],
    );
  });

  it("refuses a relative path, one outside both folders and one that climbs out", () => {
    const outside = [
      "installed/Lazurio App.exe",
      "Lazurio App.exe",
      "D:\\copy\\Lazurio App.exe",
      "C:\\a\\release-other\\Setup.exe",
      "C:\\a\\release\\..\\elsewhere\\Setup.exe",
      "C:\\..\\..\\Setup.exe",
      "\\\\server\\share\\Setup.exe",
    ];
    const result = signedFilesFrom(outside.map(listed), FOLDERS);
    assert.deepStrictEqual(result.files, []);
    assert.deepStrictEqual(
      result.problems,
      outside.map((path) => `outside the release and install folders: ${path}`),
    );
  });

  it("refuses a folder that is not an absolute Windows path", () => {
    const result = signedFilesFrom([], { release: "release", installed: FOLDERS.installed });
    assert.deepStrictEqual(result.problems, ["the release folder is not an absolute Windows path"]);
  });
});

describe("readUpdateConfig", () => {
  // A made-up marker standing for a token; it must never reach the error.
  const MARKER = "SYNTHETIC-MARKER-7f3a";

  it.effect("reads a single document", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* readUpdateConfig("provider: github\nrepo: example-app\n"), {
        provider: "github",
        repo: "example-app",
      });
    }),
  );

  it.effect("refuses two documents with a fixed message, though js-yaml gives no line", () =>
    Effect.gen(function* () {
      const error = yield* readUpdateConfig(`provider: github\n---\ntoken: ${MARKER}\n`).pipe(
        Effect.asVoid,
        Effect.flip,
      );
      assert.strictEqual(error._tag, "UnreadableUpdateConfig");
      assert.strictEqual(error.message, "app-update.yml is not readable as YAML");
      assert.notInclude(String(error), MARKER);
    }),
  );

  it.effect("refuses a broken document by its line only, never quoting it", () =>
    Effect.gen(function* () {
      for (const text of [
        `owner: Example\ntoken: ${MARKER}\n  bad: [\n`,
        `${MARKER}: a\n${MARKER}: b\n`,
        `owner: !<tag:${MARKER}> x\n`,
      ]) {
        const error = yield* readUpdateConfig(text).pipe(Effect.asVoid, Effect.flip);
        assert.match(error.message, /^app-update\.yml is not readable as YAML( \(line \d+\))?$/);
        assert.notInclude(String(error), MARKER);
        assert.notInclude(JSON.stringify(error), MARKER);
      }
    }),
  );
});
