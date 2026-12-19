import { assert, describe, it } from "@effect/vitest";
import type { AppUpdater, ResolvedUpdateFileInfo } from "electron-updater";
import { MacUpdater } from "electron-updater/out/MacUpdater.js";
import { GenericProvider } from "electron-updater/out/providers/GenericProvider.js";
import { findFile, type ProviderRuntimeOptions } from "electron-updater/out/providers/Provider.js";

import {
  mergeUpdateManifests,
  parseUpdateManifest,
  serializeUpdateManifest,
} from "../../../../scripts/lib/update-manifest.ts";
import { MACOS_BETA_IDENTITY, STANDARD_IDENTITY } from "./AppIdentity.ts";
import { acceptsBetaUpdate, acceptsBetaUpdateConfig } from "./BetaUpdatePolicy.ts";

const source = {
  provider: "generic",
  url: "https://updates.example.test/mac/",
  channel: "latest",
} as const;
const host = { source, running: "1.0.9", arch: "arm64" };
const response = { url: `${source.url}latest-mac.yml`, redirected: false };
const version = "1.0.10";
const nightly = "1.0.10-nightly.20261214.10";
const previous = "1.0.10-nightly.20261214.9";
const zip = (v: string, arch = "arm64") => `Lazurio-App-Beta-${v}-${arch}-mac.zip`;
const sha512 = btoa("a".repeat(64));
const file = { url: zip(version), sha512, size: 4321 };
const intel = { url: zip(version, "x64"), sha512: btoa("b".repeat(64)), size: 5678 };
const dmg = { ...file, url: `Lazurio-App-Beta-${version}-arm64.dmg` };
const info = { version, files: [file, intel], releaseDate: "2026-12-14T12:00:00.000Z" };
const resolve = (entry: typeof file) => ({ url: new URL(entry.url, source.url), info: entry });
const selected = resolve(file);

function input(v: string, arch: string, entry: typeof file) {
  const name = zip(v, arch);
  return parseUpdateManifest(
    `version: ${v}
files:
  - url: ${name}
    sha512: ${entry.sha512}
    size: ${entry.size}
  - url: Lazurio-App-Beta-${v}-${arch}.dmg
    sha512: ${btoa("d".repeat(64))}
    size: 5000
path: ${name}
sha512: ${entry.sha512}
releaseDate: '${info.releaseDate}'
`,
    arch,
    "macOS",
  );
}

// Use the pinned provider's actual channel resolution, YAML decoding and Mac selection.
// No Electron instance, HTTP executor or download.
class OfflineProvider extends GenericProvider {
  requested = "";
  body = "";
  override httpRequest(url: URL) {
    this.requested = url.href;
    return Promise.resolve(this.body);
  }
}

class MacSelection extends MacUpdater {
  static select(files: ResolvedUpdateFileInfo[], arm64: boolean) {
    return findFile(this.filterFilesForArch(files, arm64), "zip", ["pkg", "dmg"]);
  }
}

const providerFor = (channel: string, isAddNoCacheQuery = false) =>
  new OfflineProvider(
    { ...source, channel },
    // The internal getter is used by GenericProvider but omitted from AppUpdater.d.ts.
    { channel, isAddNoCacheQuery } as AppUpdater & { readonly isAddNoCacheQuery: boolean },
    { platform: "darwin", isUseMultipleRangeRequest: false } as ProviderRuntimeOptions,
  );

describe("packaged macOS Beta update configuration", () => {
  const beta = MACOS_BETA_IDENTITY;
  const config = {
    provider: "generic",
    url: source.url,
    updaterCacheDirName: beta.updaterCacheDirName,
  };
  const nightlyHost = { ...host, running: nightly, source: { ...source, channel: "nightly" } };
  const nightlyConfig = { ...config, channel: "nightly" };

  it("allows builder's implicit latest only on stable and requires an explicit matching nightly", () => {
    assert.isTrue(acceptsBetaUpdateConfig(beta, host, config));
    assert.isTrue(acceptsBetaUpdateConfig(beta, host, { ...config, channel: "latest" }));
    assert.isTrue(acceptsBetaUpdateConfig(beta, nightlyHost, nightlyConfig));
    assert.isFalse(acceptsBetaUpdateConfig(beta, nightlyHost, config));
    assert.isFalse(acceptsBetaUpdateConfig(beta, nightlyHost, { ...config, channel: "latest" }));
    assert.isFalse(acceptsBetaUpdateConfig(beta, host, nightlyConfig));
    assert.isFalse(acceptsBetaUpdateConfig(beta, { ...host, running: nightly }, config));
    assert.isFalse(
      acceptsBetaUpdateConfig(beta, { ...nightlyHost, running: version }, nightlyConfig),
    );
  });

  it("requires the resolved identity and independent host inputs even with a valid offer", () => {
    assert.isTrue(acceptsBetaUpdate(host, response, info, selected));
    for (const id of [undefined, STANDARD_IDENTITY, { ...beta }]) {
      assert.isFalse(acceptsBetaUpdateConfig(id, host, config));
    }
    for (const bad of [
      null,
      { ...host, source: undefined },
      { ...host, source: config },
      { ...host, source: { ...source, provider: "github" } },
      { ...host, source: { ...source, url: "https://other.invalid/mac/" } },
      { ...host, source: { ...source, channel: undefined } },
      { ...host, arch: "ia32" },
      { ...host, offer: info },
    ]) {
      assert.isFalse(acceptsBetaUpdateConfig(beta, bad, config));
    }
    for (const running of ["", "dev", "1.2", "1.0.0-preview.1", "1.0.01", "1.0.9007199254740992"]) {
      assert.isFalse(acceptsBetaUpdateConfig(beta, { ...host, running }, config), running);
    }
    for (const running of ["1.0.0-nightly.20260229.1", "1.0.0-nightly.20261215.01"]) {
      assert.isFalse(
        acceptsBetaUpdateConfig(beta, { ...nightlyHost, running }, nightlyConfig),
        running,
      );
    }
  });

  it("refuses inherited providers, alternative locations, fallback caches and extra fields", () => {
    for (const bad of [
      undefined,
      null,
      {},
      source,
      { updaterCacheDirName: beta.updaterCacheDirName },
      { ...config, provider: "github" },
      { ...config, owner: "example", repo: "example" },
      { ...config, url: "https://other.invalid/mac/" },
      { ...config, url: source.url + "sub/" },
      { ...config, channel: "stable" },
      { ...config, channel: null },
      { ...config, channel: undefined },
      { ...config, requestHeaders: {} },
    ]) {
      assert.isFalse(acceptsBetaUpdateConfig(beta, host, bad));
    }
    for (const updaterCacheDirName of [
      undefined,
      "",
      beta.productName,
      STANDARD_IDENTITY.updaterCacheDirName,
      "../" + beta.updaterCacheDirName,
      beta.updaterCacheDirName + "/",
    ]) {
      assert.isFalse(acceptsBetaUpdateConfig(beta, host, { ...config, updaterCacheDirName }));
    }
    for (const url of [
      "https://github.com/example/releases/",
      source.url + "arm64/",
      source.url + "../",
      source.url + "?x",
    ]) {
      assert.isFalse(
        acceptsBetaUpdateConfig(beta, { ...host, source: { ...source, url } }, { ...config, url }),
      );
    }
  });
});

describe("private macOS Beta update metadata", () => {
  it.each([
    { channel: "latest", running: host.running, offered: version },
    { channel: "nightly", running: previous, offered: nightly },
  ])(
    "checks the real $channel Mac selection in both merge orders with companion DMGs",
    async ({ channel, running, offered }) => {
      const arm = input(offered, "arm64", file);
      const x64 = input(offered, "x64", intel);
      for (const reverse of [false, true]) {
        const merged = reverse
          ? mergeUpdateManifests(x64, arm, "macOS")
          : mergeUpdateManifests(arm, x64, "macOS");
        const provider = providerFor(channel, reverse);
        provider.body = serializeUpdateManifest(merged, { platformLabel: "macOS" });
        const parsed = await provider.getLatestVersion();
        const manifest = { url: provider.requested, redirected: false };
        assert.strictEqual(new URL(manifest.url).pathname, `/mac/${channel}-mac.yml`);
        assert.strictEqual(new URL(manifest.url).searchParams.has("noCache"), reverse);
        const files = provider.resolveFiles(parsed);
        assert.lengthOf(files, 4);
        for (const arch of ["x64", "arm64"]) {
          // MacUpdater passes true on Apple Silicon even when running an x64 build under Rosetta.
          const choice = MacSelection.select(files, arch === "arm64");
          assert.strictEqual(choice?.url.href, source.url + zip(offered, arch));
          const target = { running, arch, source: { ...source, channel } };
          assert.isTrue(acceptsBetaUpdate(target, manifest, parsed, choice));
          assert.isFalse(
            acceptsBetaUpdate(
              target,
              manifest,
              parsed,
              MacSelection.select(files, arch !== "arm64"),
            ),
          );
        }
      }
    },
  );

  it("refuses a selectable standard or stale ZIP even when the version field is correct", async () => {
    const provider = providerFor("latest");
    const merged = mergeUpdateManifests(
      input(version, "arm64", file),
      input(version, "x64", intel),
      "macOS",
    );
    for (const name of [file.url.replace("-Beta", ""), zip(host.running)]) {
      provider.body = serializeUpdateManifest(merged, { platformLabel: "macOS" }).replace(
        file.url,
        name,
      );
      const parsed = await provider.getLatestVersion();
      const choice = MacSelection.select(provider.resolveFiles(parsed), true);
      assert.strictEqual(choice?.info.url, name);
      assert.isFalse(acceptsBetaUpdate(host, response, parsed, choice));
    }
  });

  it("refuses Intel fallback on Apple Silicon and non-ZIP fallback on Intel", () => {
    for (const [arch, entry] of [
      ["arm64", intel],
      ["x64", { ...intel, url: "other.bin" }],
    ] as const) {
      const choice = MacSelection.select([resolve(entry)], arch === "arm64");
      assert.strictEqual(choice?.info.url, entry.url);
      const target = { ...host, arch };
      assert.isFalse(acceptsBetaUpdate(target, response, { ...info, files: [entry] }, choice));
    }
  });

  it("checks the resolved target, size and digest against the exact entry", () => {
    assert.isTrue(acceptsBetaUpdate(host, response, info, selected));
    assert.isTrue(acceptsBetaUpdate({ ...host, arch: "x64" }, response, info, resolve(intel)));
    assert.isFalse(acceptsBetaUpdate({ ...host, arch: "ia32" }, response, info, selected));
    for (const bad of [
      undefined,
      null,
      resolve(intel),
      resolve(dmg),
      { ...selected, packageInfo: {} },
      { ...selected, url: new URL(file.url, "https://elsewhere.test/mac/") },
      { ...selected, url: new URL(file.url + "?other", source.url) },
      { ...selected, info: intel },
      resolve({ ...file, size: file.size + 1 }),
      resolve({ ...file, sha512: intel.sha512 }),
    ]) {
      assert.isFalse(acceptsBetaUpdate(host, response, info, bad));
    }
  });

  it("requires a strictly newer canonical ADR 0005 version on the running channel", () => {
    const offer = (running: string, offered: string, channel = "latest") => {
      const arm = { ...file, url: zip(offered) };
      const x64 = { ...intel, url: zip(offered, "x64") };
      return acceptsBetaUpdate(
        { ...host, running, source: { ...source, channel } },
        { ...response, url: source.url + channel + "-mac.yml" },
        { ...info, version: offered, files: [arm, x64] },
        resolve(arm),
      );
    };
    assert.isTrue(offer(previous, nightly, "nightly"));
    assert.isFalse(offer(nightly, previous, "nightly"));
    assert.isFalse(offer(nightly, version));
    assert.isFalse(offer(nightly, version, "nightly"));
    assert.isFalse(offer("1.0.9", nightly));
    assert.isFalse(offer("1.0.9", nightly, "nightly"));
    assert.isFalse(offer(previous, nightly));
    assert.isFalse(offer("1.0.9", version, "nightly"));
    assert.isFalse(offer(version, version));
    assert.isFalse(offer(version, "1.0.9"));
    for (const bad of [
      "",
      "dev",
      "1.0.1-beta.1",
      "1.0.01",
      "1.0.1+build",
      "1.0.1-nightly.20260229.1",
      "1.0.1-nightly.20261214.01",
      "1.0.9007199254740992",
    ]) {
      assert.isFalse(offer(bad, version), bad);
      assert.isFalse(offer("1.0.0", bad), bad);
      assert.isFalse(offer(bad, nightly, "nightly"), bad);
      assert.isFalse(offer("1.0.0-nightly.20260101.1", bad, "nightly"), bad);
    }
  });

  it("requires independent generic configuration and an exact direct manifest URL", () => {
    for (const bad of [
      undefined,
      null,
      {},
      { ...source, provider: "github" },
      { ...source, channel: "other" },
      { ...source, url: "https://elsewhere.test/mac/" },
    ]) {
      assert.isFalse(acceptsBetaUpdate({ ...host, source: bad }, response, info, selected));
    }
    for (const channel of [
      "",
      "trial",
      "stable",
      "nightly",
      "Nightly",
      "../trial",
      "trial?x",
      "trial/mac",
    ]) {
      assert.isFalse(
        acceptsBetaUpdate(
          { ...host, source: { ...source, channel } },
          { ...response, url: `${source.url}${channel}-mac.yml` },
          info,
          selected,
        ),
        channel,
      );
    }
    for (const url of [
      "https://updates.example.test/arm64/",
      "http://updates.example.test/",
      "https://github.com/example/releases/",
      "https://api.github.com/",
      "https://releases.example-.test/",
      "https://127.0.0.1/",
      "https://user@updates.example.test/",
      "https://updates.example.test/../mac/",
      "https://updates.example.test/mac/?token=x",
      "https://updates.example.test/mac/#x",
      "https://updates.example.test/%2e%2e/",
      "https://updates.example.test/mac",
    ]) {
      assert.isFalse(
        acceptsBetaUpdate(
          { ...host, source: { ...source, url } },
          { ...response, url: url + "latest-mac.yml" },
          info,
          { ...selected, url: new URL(file.url, url) },
        ),
        url,
      );
    }
    for (const url of [
      "https://updates.example.test.evil.test/mac/latest-mac.yml",
      "https://updates.example.test/latest-mac.yml",
      source.url + "nightly-mac.yml",
      source.url + "trial.yml",
      response.url + "?other",
      response.url + "?noCache=1&other",
      response.url + "?noCache=",
      source.url + "latest-mac-x64.yml",
      response.url + "#other",
    ]) {
      assert.isFalse(acceptsBetaUpdate(host, { ...response, url }, info, selected), url);
    }
    assert.isFalse(acceptsBetaUpdate(host, { ...response, redirected: true }, info, selected));
    assert.isFalse(acceptsBetaUpdate(host, { url: response.url }, info, selected));
  });

  it("refuses ambiguous manifests, replacements, alternate locations and inconsistent hashes", () => {
    for (const url of [
      zip("1.0.11"),
      file.url.replace("-Beta", ""),
      dmg.url,
      "other.zip",
      file.url + ".blockmap",
      source.url + file.url,
      "//elsewhere.test/" + file.url,
      "../" + file.url,
      "./" + file.url,
      "%2f" + file.url,
      file.url + "?x",
      file.url + "#x",
      file.url + "\n",
    ]) {
      assert.isFalse(
        acceptsBetaUpdate(host, response, { ...info, files: [{ ...file, url }, intel] }, selected),
        url,
      );
    }
    assert.isFalse(acceptsBetaUpdate(host, response, null, selected));
    for (const bad of [
      { version: null },
      { files: [] },
      { files: [file, file] },
      { files: [dmg] },
      { files: [file] },
      { files: [file, intel, dmg] },
      { files: [file, intel, dmg, dmg] },
      {
        files: [
          file,
          intel,
          dmg,
          { ...dmg, url: dmg.url.replace("-Beta", "").replace("arm64", "x64") },
        ],
      },
      { files: [file, intel, { ...file, url: "other-arm64.zip" }] },
      { path: file.url, sha512 },
      { path: file.url },
      { sha512 },
      { path: dmg.url, sha512 },
      { path: file.url, sha512: btoa("b".repeat(64)) },
      { packages: {} },
      { channel: "nightly" },
      { url: source.url },
      { releaseDate: "no" },
    ]) {
      assert.isFalse(acceptsBetaUpdate(host, response, { ...info, ...bad }, selected));
    }
    for (const bad of [
      { sha512: undefined },
      { sha512: "short" },
      { sha512: btoa("a".repeat(63)) },
      { sha512: "A".repeat(85) + "B==" },
      { sha2: "other" },
      { sha2: "a".repeat(64), sha512: undefined },
      { size: 0 },
      { size: 1.1 },
      { size: Number.MAX_SAFE_INTEGER + 1 },
      { arch: "x64" },
      { blockMapSize: 1 },
    ]) {
      assert.isFalse(
        acceptsBetaUpdate(
          host,
          response,
          { ...info, files: [file, { ...intel, ...bad }] },
          selected,
        ),
      );
    }
  });
});
