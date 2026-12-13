// Whether every file a Windows build must sign is validly signed by the expected publisher
// (Lazurio/lazurio-app-v2#8). The publisher is compared as electron-updater 6.8.9 compares an
// update's signer: a distinguished name on each of its keys, a plain name against the CN.
import { parseDn } from "builder-util-runtime";

// System.Management.Automation.SignatureStatus.Valid, as ConvertTo-Json writes the enum.
export const VALID = 0;

export interface SignedFile {
  // Relative to the build's release folder, with forward slashes.
  readonly path: string;
  readonly status: number | null;
  readonly subject: string | null;
}

export const publisherMatches = (expected: string, subject: string): boolean => {
  const wanted = parseDn(expected);
  const signer = parseDn(subject);
  if (wanted.size > 0)
    return [...wanted.keys()].every((key) => wanted.get(key) === signer.get(key));
  return expected === signer.get("CN");
};

// The files a Windows build of `version` must sign: the installer, its uninstaller (electron-builder
// 26 writes and signs it next to the installer as `<installer name without "exe">__uninstaller.exe`
// unless a custom NSIS script is used), the app, the helpers and Agent Desktop's engine, which
// electron-builder signs while it copies them in as extraResources.
export const requiredWindowsFiles = (version: string): ReadonlyArray<string> => [
  `Lazurio-App-Setup-${version}.exe`,
  `Lazurio-App-Setup-${version}.__uninstaller.exe`,
  "win-unpacked/Lazurio App.exe",
  "win-unpacked/resources/helpers/lazurio-tailnet.exe",
  "win-unpacked/resources/helpers/lazurio-device.exe",
  "win-unpacked/resources/helpers/agent-desktop.exe",
];

export const signatureProblems = (input: {
  readonly expectedPublisher: string | undefined;
  readonly required: ReadonlyArray<string>;
  // Every .exe the build left, not only the required ones: an unexpected unsigned one fails too.
  readonly files: ReadonlyArray<SignedFile>;
}): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  const publisher = input.expectedPublisher?.trim() ?? "";
  if (publisher === "")
    problems.push("the expected publisher (AZURE_SIGNING_PUBLISHER) is not set");
  if (input.required.length === 0) problems.push("no file is named as required");
  const found = new Set(input.files.map((file) => file.path));
  for (const path of input.required) {
    if (!found.has(path)) problems.push(`missing: ${path}`);
  }
  for (const file of input.files) {
    if (file.status !== VALID) {
      problems.push(`not validly signed (status ${file.status}): ${file.path}`);
    } else if (
      publisher !== "" &&
      (file.subject === null || !publisherMatches(publisher, file.subject))
    ) {
      problems.push(`signed by another publisher: ${file.path}`);
    }
  }
  return problems;
};
