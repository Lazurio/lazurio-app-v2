import { assert, describe, it } from "@effect/vitest";

import {
  VALID,
  publisherMatches,
  requiredWindowsFiles,
  signatureProblems,
  updateConfigProblems,
  type SignedFile,
} from "./windows-signature.ts";

// Synthetic data only: a made-up publisher, no real certificate.
const PUBLISHER = "Example Signer s.r.o.";
const SUBJECT = "CN=Example Signer s.r.o., O=Example Signer s.r.o., L=Praha, C=CZ";
const VERSION = "1.0.0-nightly.20261213.1";
const NOT_SIGNED = 2;
const HASH_MISMATCH = 1;
const FEED = { owner: "Example", repo: "example-app" };

const signed = (path: string, subject: string = SUBJECT): SignedFile => ({
  path,
  status: VALID,
  subject,
  timestamped: true,
});
const allSigned = (): Array<SignedFile> =>
  requiredWindowsFiles(VERSION).map((path) => signed(path));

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
  it("names the installer and, as installed, the uninstaller, elevate.exe and the engine", () => {
    const files = requiredWindowsFiles(VERSION);
    assert.include(files, `release/Lazurio-App-Setup-${VERSION}.exe`);
    assert.include(files, "installed/Uninstall Lazurio App.exe");
    assert.include(files, "installed/resources/elevate.exe");
    assert.include(files, "installed/resources/helpers/agent-desktop.exe");
    assert.notInclude(files, `release/Lazurio-App-Setup-${VERSION}.__uninstaller.exe`);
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

  it("stops on a missing file, such as the installed uninstaller", () => {
    const files = allSigned().filter((file) => file.path !== "installed/Uninstall Lazurio App.exe");
    assert.deepStrictEqual(check(files), ["missing: installed/Uninstall Lazurio App.exe"]);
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

  it("stops on another publisher, a second one or a plain string", () => {
    for (const publisherName of [["Someone Else"], [PUBLISHER, "Someone Else"], PUBLISHER]) {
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

  it("stops on another feed", () => {
    assert.deepStrictEqual(check(config({ repo: "other-app", publisherName: [PUBLISHER] })), [
      "app-update.yml repo is not example-app",
    ]);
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
