import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { MACOS_BETA_IDENTITY, resolveAppIdentity } from "./AppIdentity.ts";
import * as MacSelfUpdate from "./MacSelfUpdate.ts";

// Fail-closed guard for macOS Beta updates: without an approved private source, signature mark,
// and isolated generic feed metadata, Beta updates stay completely inactive with zero network I/O.
type BetaUpdateRefusalReason =
  | "invalid-identity"
  | "unsigned-bundle"
  | "missing-update-config"
  | "invalid-update-config"
  | "non-generic-provider"
  | "unexpected-feed-fields"
  | "invalid-cache-dir"
  | "invalid-feed-url"
  | "disallowed-host"
  | "no-approved-private-source";

const ALLOWED_GENERIC_FIELDS: ReadonlySet<string> = new Set([
  "provider",
  "url",
  "channel",
  "updaterCacheDirName",
  "useMultipleRangeRequest",
]);

const unquoteScalar = (raw: string): Option.Option<string> => {
  const trimmed = raw.trim();
  if (trimmed === "") return Option.none();
  const first = trimmed[0];
  if (first === "'" || first === '"') {
    if (trimmed.length < 2 || trimmed[trimmed.length - 1] !== first) return Option.none();
    const inner = trimmed.slice(1, -1);
    if (inner.includes("\n") || inner.includes("\r")) return Option.none();
    return Option.some(inner);
  }
  if (/[\r\n]/u.test(trimmed)) return Option.none();
  return Option.some(trimmed);
};

const parseFlatYaml = (text: string): Option.Option<ReadonlyMap<string, string>> => {
  const entries = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    // Reject indented nested structures or sequence entries in app-update.yml.
    if (/^\s/u.test(rawLine) || trimmed.startsWith("-")) return Option.none();
    const colon = rawLine.indexOf(":");
    if (colon <= 0) return Option.none();
    const key = rawLine.slice(0, colon).trim();
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/u.test(key) || entries.has(key)) return Option.none();
    const value = unquoteScalar(rawLine.slice(colon + 1));
    if (Option.isNone(value)) return Option.none();
    entries.set(key, value.value);
  }
  return entries.size > 0 ? Option.some(entries) : Option.none();
};

const isDisallowedHost = (hostname: string): boolean => {
  const normalized = hostname.toLowerCase().replace(/\.$/u, "");
  if (
    normalized === "github.com" ||
    normalized.endsWith(".github.com") ||
    normalized === "githubusercontent.com" ||
    normalized.endsWith(".githubusercontent.com") ||
    normalized === "localhost" ||
    normalized.endsWith(".localhost")
  ) {
    return true;
  }
  if (normalized.startsWith("[") || normalized.includes(":")) return true;
  return /^(?:\d+\.){3}\d+$/u.test(normalized) || /^\d+$/u.test(normalized);
};

// Always refuses in K1: classifies invalid/public metadata first and otherwise reports that no
// approved private Beta update source is configured yet.
export const betaUpdateRefusal = (options: {
  readonly packageJson: string;
  readonly appUpdateYml: Option.Option<string>;
}): BetaUpdateRefusalReason => {
  const identityResult = Effect.runSync(
    Effect.result(
      resolveAppIdentity({
        packageJson: options.packageJson,
        platform: "darwin",
        packaged: true,
      }),
    ),
  );
  if (Result.isFailure(identityResult) || identityResult.success.variant !== "macos-beta") {
    return "invalid-identity";
  }
  if (!MacSelfUpdate.allowedBy(options.packageJson)) {
    return "unsigned-bundle";
  }
  if (Option.isNone(options.appUpdateYml)) {
    return "missing-update-config";
  }
  const config = parseFlatYaml(options.appUpdateYml.value);
  if (Option.isNone(config)) {
    return "invalid-update-config";
  }
  const entries = config.value;
  if (entries.get("provider") !== "generic") {
    return "non-generic-provider";
  }
  for (const key of entries.keys()) {
    if (!ALLOWED_GENERIC_FIELDS.has(key)) {
      return "unexpected-feed-fields";
    }
  }
  if (entries.get("updaterCacheDirName") !== MACOS_BETA_IDENTITY.updaterCacheDirName) {
    return "invalid-cache-dir";
  }
  const rawUrl = entries.get("url");
  const parsedUrl = rawUrl === undefined ? null : URL.parse(rawUrl);
  if (
    parsedUrl === null ||
    parsedUrl.protocol !== "https:" ||
    parsedUrl.username !== "" ||
    parsedUrl.password !== "" ||
    parsedUrl.port !== "" ||
    parsedUrl.search !== "" ||
    parsedUrl.hash !== "" ||
    parsedUrl.hostname === ""
  ) {
    return "invalid-feed-url";
  }
  if (isDisallowedHost(parsedUrl.hostname)) {
    return "disallowed-host";
  }
  return "no-approved-private-source";
};
