import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { runsAtLeast } from "./UpdateChannel.ts";

// Strict subset of GenericServerOptions and parsed UpdateInfo for one full Mac ZIP.
// Refuse extra fields (including packages, sha2 and block map overrides) instead of
// validating a projection that could differ from what electron-updater consumes.
const Zip = Schema.Struct({
  url: Schema.String,
  // Canonical base64 of 64 bytes, including zero padding bits in the last sextet.
  sha512: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9+/]{85}[AQgw]==$/u)),
  size: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
});
export type BetaZip = typeof Zip.Type;
const decode = Schema.decodeUnknownOption(
  Schema.Struct({
    host: Schema.Struct({
      source: Schema.Struct({
        provider: Schema.Literal("generic"),
        url: Schema.String,
        channel: Schema.String,
      }),
      arch: Schema.Literals(["arm64", "x64"]),
      running: Schema.String,
    }),
    response: Schema.Struct({ url: Schema.String, redirected: Schema.Literal(false) }),
    info: Schema.Struct({
      version: Schema.String,
      releaseDate: Schema.String,
      files: Schema.Tuple([Zip]),
      path: Schema.optionalKey(Schema.String),
      sha512: Schema.optionalKey(Schema.String),
    }),
  }),
  { onExcessProperty: "error" },
);

const canonicalInstant = (value: string): boolean =>
  Option.exists(DateTime.make(value), (instant) => DateTime.formatIso(instant) === value);

// runsAtLeast checks both ADR 0005 shapes. Also rule out lossy numbers and impossible dates.
const canonicalNumbers = (version: string): boolean => {
  const parts = version.split(/-nightly\.|\./u);
  if (!parts.every((part) => Number.isSafeInteger(Number(part)) && String(Number(part)) === part)) {
    return false;
  }
  const date = parts[3];
  return (
    date === undefined ||
    canonicalInstant(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T00:00:00.000Z`)
  );
};

const validBase = (value: string, arch: "arm64" | "x64"): boolean => {
  const base = URL.parse(value);
  return (
    base !== null &&
    base.protocol === "https:" &&
    value === base.origin + base.pathname &&
    base.hostname.length <= 253 &&
    /\.[a-z]+$/u.test(base.hostname) &&
    base.hostname
      .split(".")
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) &&
    !/(?:^|\.)(?:github\.com|githubusercontent\.com|github\.io|localhost)$/u.test(base.hostname) &&
    /^\/(?:[A-Za-z0-9_-]+\/)*$/u.test(base.pathname) &&
    // MacUpdater also searches the entire resolved pathname for "arm64".
    (arch !== "x64" || !base.pathname.includes("arm64"))
  );
};

// The host supplies the approved source and target architecture independently of UpdateInfo.
// A transport must supply the actual manifest URL and redirect history. This checks only
// metadata consistency, never entitlement, downloaded bytes or the native signature.
export const selectBetaZip = (
  host: unknown,
  response: unknown,
  info: unknown,
): Option.Option<BetaZip> => {
  const decoded = decode({ host, response, info });
  if (Option.isNone(decoded)) return Option.none();
  const {
    host: { source, arch, running },
    response: manifest,
    info: offer,
  } = decoded.value;
  const { url, channel } = source;
  if (
    !validBase(url, arch) ||
    !/^[a-z][a-z0-9-]*$/u.test(channel) ||
    ["latest", "stable", "nightly"].includes(channel) ||
    manifest.url !== `${url}${channel}-mac.yml`
  ) {
    return Option.none();
  }

  const {
    version,
    files: [file],
    path,
    sha512,
  } = offer;
  if (
    !runsAtLeast(version, running) ||
    runsAtLeast(running, version) ||
    !canonicalNumbers(running) ||
    !canonicalNumbers(version) ||
    !canonicalInstant(offer.releaseDate)
  ) {
    return Option.none();
  }

  const matches =
    file.url === `Lazurio-App-Beta-${version}-${arch}-mac.zip` &&
    ((path === undefined && sha512 === undefined) || (path === file.url && sha512 === file.sha512));
  return matches ? Option.some(file) : Option.none();
};

export const acceptsBetaUpdate = (host: unknown, response: unknown, info: unknown): boolean =>
  Option.isSome(selectBetaZip(host, response, info));
