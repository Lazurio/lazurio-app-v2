import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MACOS_BETA_IDENTITY } from "./AppIdentity.ts";
import { channelOfVersion, runsAtLeast, UpdateChannel } from "./UpdateChannel.ts";

// Strict subset of GenericServerOptions and merged Mac metadata.
// Refuse extra fields (including packages, sha2 and block map overrides) instead of
// validating a projection that could differ from what electron-updater consumes.
const Artifact = Schema.Struct({
  url: Schema.String,
  // Canonical base64 of 64 bytes, including zero padding bits in the last sextet.
  sha512: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9+/]{85}[AQgw]==$/u)),
  size: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
});
const GenericSource = Schema.Struct({
  provider: Schema.Literal("generic"),
  url: Schema.String,
});
const Host = Schema.Struct({
  source: Schema.Struct({ ...GenericSource.fields, channel: UpdateChannel }),
  arch: Schema.Literals(["arm64", "x64"]),
  running: Schema.String,
});
const decodeConfig = Schema.decodeUnknownOption(
  Schema.Struct({
    host: Host,
    config: Schema.Struct({
      ...GenericSource.fields,
      channel: Schema.optionalKey(UpdateChannel),
      updaterCacheDirName: Schema.Literal(MACOS_BETA_IDENTITY.updaterCacheDirName),
    }),
  }),
  { onExcessProperty: "error" },
);
const decode = Schema.decodeUnknownOption(
  Schema.Struct({
    host: Host,
    response: Schema.Struct({ url: Schema.String, redirected: Schema.Literal(false) }),
    info: Schema.Struct({
      version: Schema.String,
      releaseDate: Schema.String,
      // The merger strips legacy path/sha512 aliases. Each architecture contributes
      // one ZIP and, for DMG + ZIP builds, one companion disk image.
      files: Schema.Union([
        Schema.Tuple([Artifact, Artifact]),
        Schema.Tuple([Artifact, Artifact, Artifact, Artifact]),
      ]),
    }),
    selected: Schema.Struct({ url: Schema.URL, info: Artifact }),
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

const validBase = (value: string): boolean => {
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
    !base.pathname.includes("arm64")
  );
};

const validHost = ({ source, running }: typeof Host.Type): boolean =>
  validBase(source.url) &&
  channelOfVersion(running) === source.channel &&
  canonicalNumbers(running);

// resolveAppIdentity returns the canonical object. The host must approve the source
// independently. Matching decoded app-update.yml proves neither origin nor access.
export const acceptsBetaUpdateConfig = (
  identity: unknown,
  host: unknown,
  config: unknown,
): boolean => {
  if (identity !== MACOS_BETA_IDENTITY) return false;
  const decoded = decodeConfig({ host, config });
  if (Option.isNone(decoded)) return false;
  const { host: target, config: disk } = decoded.value;
  return (
    validHost(target) &&
    // Before an offer exists, use the same ADR parser to reject unknown running builds.
    runsAtLeast(target.running, target.running) &&
    disk.url === target.source.url &&
    (disk.channel ?? "latest") === target.source.channel
  );
};

export type BetaUpdateHost = typeof Host.Type;

export const acceptsBetaManifestUrl = (
  { url, channel }: BetaUpdateHost["source"],
  address: string,
) => {
  // GenericProvider may append Date.now().toString(32) to the manifest only.
  return address.replace(/\?noCache=[1-9a-v][0-9a-v]{0,10}$/u, "") === `${url}${channel}-mac.yml`;
};

// The approved source and target architecture come from the host, independently of
// the offer. Compare the updater's actual ResolvedUpdateFileInfo before download.
// This cannot establish entitlement, redirect history, file contents or signature.
export const acceptsBetaUpdate = (
  host: unknown,
  response: unknown,
  info: unknown,
  selected: unknown,
): boolean => {
  const decoded = decode({ host, response, info, selected });
  if (Option.isNone(decoded)) return false;
  const {
    host: { source, arch, running },
    response: manifest,
    info: { version, files, releaseDate },
    selected: choice,
  } = decoded.value;
  const { url, channel } = source;
  if (
    !validHost(decoded.value.host) ||
    !acceptsBetaManifestUrl(source, manifest.url) ||
    channelOfVersion(version) !== channel ||
    !runsAtLeast(version, running) ||
    runsAtLeast(running, version) ||
    !canonicalNumbers(version) ||
    !canonicalInstant(releaseDate)
  ) {
    return false;
  }

  const prefix = `Lazurio-App-Beta-${version}-`;
  const expected = new Set([`${prefix}arm64-mac.zip`, `${prefix}x64-mac.zip`]);
  if (files.length === 4) {
    expected.add(`${prefix}arm64.dmg`);
    expected.add(`${prefix}x64.dmg`);
  }
  if (!files.every((file) => expected.delete(file.url))) return false;

  const name = `${prefix}${arch}-mac.zip`;
  const zip = files.find((file) => file.url === name);
  return (
    zip !== undefined &&
    choice.url.href === url + name &&
    choice.info.url === name &&
    choice.info.size === zip.size &&
    choice.info.sha512 === zip.sha512
  );
};
