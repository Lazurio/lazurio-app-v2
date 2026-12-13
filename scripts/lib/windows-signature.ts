// Whether every file a Windows build must sign is validly signed and timestamped by the expected
// publisher, and whether the installed app keeps that publisher for its updates (#8). The
// publisher is compared as electron-updater 6.8.9 compares an update's signer.
import { parseDn } from "builder-util-runtime";

// System.Management.Automation.SignatureStatus.Valid, as ConvertTo-Json writes the enum.
export const VALID = 0;

export interface SignedFile {
  // `release/` for the release folder, `installed/` for the installed app, forward slashes.
  readonly path: string;
  readonly status: number | null;
  readonly subject: string | null;
  readonly timestamped: boolean;
}

export const publisherMatches = (expected: string, subject: string): boolean => {
  const wanted = parseDn(expected);
  const signer = parseDn(subject);
  if (wanted.size > 0)
    return [...wanted.keys()].every((key) => wanted.get(key) === signer.get(key));
  return expected === signer.get("CN");
};

// The installer and what it installs. electron-builder 26.16.1 deletes its signed uninstaller
// after embedding it (NsisTarget.js l. 315), so the uninstaller is checked as installed, and it
// packs and signs elevate.exe unless packElevateHelper is false (nsisUtil.js l. 63-110).
export const requiredWindowsFiles = (version: string): ReadonlyArray<string> => [
  `release/Lazurio-App-Setup-${version}.exe`,
  "installed/Lazurio App.exe",
  "installed/Uninstall Lazurio App.exe",
  "installed/resources/elevate.exe",
  "installed/resources/helpers/lazurio-tailnet.exe",
  "installed/resources/helpers/lazurio-device.exe",
  "installed/resources/helpers/agent-desktop.exe",
];

const blank = (value: string | undefined): boolean => (value?.trim() ?? "") === "";

export const signatureProblems = (input: {
  readonly expectedPublisher: string | undefined;
  readonly required: ReadonlyArray<string>;
  // Every .exe found, not only the required ones: an unexpected unsigned one fails too.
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
    } else if (!file.timestamped) {
      problems.push(`signed without a timestamp: ${file.path}`);
    }
  }
  return problems;
};

export interface UpdateFeed {
  readonly owner: string;
  readonly repo: string;
}

// electron-updater checks an update's signature only when the installed app's
// resources/app-update.yml names a publisher (NsisUpdater.js l. 84-99), and accepts a signer that
// matches any name listed, so exactly the expected one must be there, for the expected feed.
export const updateConfigProblems = (input: {
  readonly expectedPublisher: string | undefined;
  readonly feed: UpdateFeed;
  readonly config: unknown;
}): ReadonlyArray<string> => {
  if (blank(input.expectedPublisher))
    return ["the expected publisher (AZURE_SIGNING_PUBLISHER) is not set"];
  if (typeof input.config !== "object" || input.config === null || Array.isArray(input.config))
    return ["app-update.yml holds no settings"];
  const config = input.config as Readonly<Record<string, unknown>>;
  const problems: Array<string> = [];
  const expected = { provider: "github", owner: input.feed.owner, repo: input.feed.repo };
  for (const [key, value] of Object.entries(expected)) {
    if (config[key] !== value) problems.push(`app-update.yml ${key} is not ${value}`);
  }
  // The same owner and repo can point elsewhere: electron-updater 6.8.9 builds the feed's address
  // from host and protocol (builder-util-runtime 9.7.0 githubUrl), and a token or `private` turns
  // to the API of PrivateGitHubProvider (providerFactory.js l. 22-30). Only github.com over HTTPS.
  if (config["host"] !== undefined && config["host"] !== "github.com")
    problems.push("app-update.yml host is not github.com");
  if (config["protocol"] !== undefined && config["protocol"] !== "https")
    problems.push("app-update.yml protocol is not https");
  if (config["token"] !== undefined || config["private"] !== undefined)
    problems.push("app-update.yml names a token or a private feed");
  const names = config["publisherName"];
  if (names === undefined || names === null) {
    problems.push("app-update.yml names no publisher, so updates would not be verified");
  } else if (
    !Array.isArray(names) ||
    names.length !== 1 ||
    names[0] !== input.expectedPublisher?.trim()
  ) {
    problems.push("app-update.yml names another publisher than the expected one");
  }
  return problems;
};
