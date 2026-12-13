import { assert, describe, it } from "@effect/vitest";

import {
  VALID,
  publisherMatches,
  requiredWindowsFiles,
  signatureProblems,
  type SignedFile,
} from "./windows-signature.ts";

// Synthetic data only: a made-up publisher, no real certificate.
const PUBLISHER = "Example Signer s.r.o.";
const SUBJECT = "CN=Example Signer s.r.o., O=Example Signer s.r.o., L=Praha, C=CZ";
const VERSION = "1.0.0-nightly.20261213.1";
const NOT_SIGNED = 2;
const HASH_MISMATCH = 1;

const signed = (path: string, subject: string = SUBJECT): SignedFile => ({
  path,
  status: VALID,
  subject,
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
  it("names electron-builder 26's uninstaller beside the installer", () => {
    const files = requiredWindowsFiles(VERSION);
    assert.include(files, `Lazurio-App-Setup-${VERSION}.exe`);
    assert.include(files, `Lazurio-App-Setup-${VERSION}.__uninstaller.exe`);
    assert.include(files, "win-unpacked/resources/helpers/agent-desktop.exe");
  });
});

describe("signatureProblems", () => {
  const check = (
    files: ReadonlyArray<SignedFile>,
    expectedPublisher: string | undefined = PUBLISHER,
  ) => signatureProblems({ expectedPublisher, required: requiredWindowsFiles(VERSION), files });

  it("passes when every required file is validly signed by the publisher", () => {
    assert.deepStrictEqual(check(allSigned()), []);
  });

  it("stops on a missing file, such as the uninstaller", () => {
    const files = allSigned().filter((file) => !file.path.endsWith("__uninstaller.exe"));
    assert.deepStrictEqual(check(files), [
      `missing: Lazurio-App-Setup-${VERSION}.__uninstaller.exe`,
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
      "signed by another publisher: win-unpacked/resources/helpers/lazurio-device.exe",
    ]);
  });

  it("stops on an invalid or missing signature, also on an exe nobody listed", () => {
    const files = [
      ...allSigned().map((file) =>
        file.path === "win-unpacked/Lazurio App.exe"
          ? { path: file.path, status: HASH_MISMATCH, subject: file.subject }
          : file,
      ),
      { path: "win-unpacked/unexpected.exe", status: NOT_SIGNED, subject: null },
    ];
    assert.deepStrictEqual(check(files), [
      `not validly signed (status ${HASH_MISMATCH}): win-unpacked/Lazurio App.exe`,
      `not validly signed (status ${NOT_SIGNED}): win-unpacked/unexpected.exe`,
    ]);
  });

  it("stops when no file is named as required", () => {
    assert.include(
      signatureProblems({ expectedPublisher: PUBLISHER, required: [], files: allSigned() }),
      "no file is named as required",
    );
  });
});
