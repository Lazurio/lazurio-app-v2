import { assert, describe, it } from "@effect/vitest";
import type { AppUpdater, ResolvedUpdateFileInfo } from "electron-updater";
import { MacUpdater } from "electron-updater/out/MacUpdater.js";
import { GenericProvider } from "electron-updater/out/providers/GenericProvider.js";
import { findFile, type ProviderRuntimeOptions } from "electron-updater/out/providers/Provider.js";

import { acceptsBetaUpdate } from "./BetaUpdatePolicy.ts";

const source = {
  provider: "generic",
  url: "https://updates.example.test/mac/",
  channel: "trial",
} as const;
const host = { source, running: "1.0.9", arch: "arm64" };
const response = { url: `${source.url}trial-mac.yml`, redirected: false };
const version = "1.0.10";
const zip = (v: string, arch = "arm64") => `Lazurio-App-Beta-${v}-${arch}-mac.zip`;
const sha512 = btoa("a".repeat(64));
const file = { url: zip(version), sha512, size: 4321 };
const dmg = { ...file, url: `Lazurio-App-Beta-${version}-arm64.dmg` };
const info = { version, files: [file], releaseDate: "2026-12-14T12:00:00.000Z" };

// Exercise the pinned provider's actual channel resolution, YAML decoding and file selection
// without constructing Electron, an HTTP executor or a native updater.
class OfflineProvider extends GenericProvider {
  override httpRequest(url: URL) {
    assert.strictEqual(url.href, response.url);
    return Promise.resolve(`version: ${version}
files:
  - url: ${file.url}
    sha512: ${sha512}
    size: ${file.size}
path: ${file.url}
sha512: ${sha512}
releaseDate: '${info.releaseDate}'
`);
  }
}

class MacSelection extends MacUpdater {
  static filter(files: ResolvedUpdateFileInfo[], arm64: boolean) {
    return this.filterFilesForArch(files, arm64);
  }
}

describe("private macOS Beta update metadata", () => {
  it("accepts the generic Mac channel and exact full ZIP, but no alternate Mac targets", async () => {
    const provider = new OfflineProvider(
      source,
      { channel: null } as AppUpdater,
      { platform: "darwin", isUseMultipleRangeRequest: false } as ProviderRuntimeOptions,
    );
    const parsed = await provider.getLatestVersion();
    assert.isTrue(acceptsBetaUpdate(host, response, parsed));
    const mixed = { ...parsed, files: [file, dmg] };
    const selected = findFile(MacSelection.filter(provider.resolveFiles(mixed), true), "zip", [
      "pkg",
      "dmg",
    ]);
    assert.strictEqual(selected?.url.href, source.url + file.url);
    assert.isFalse(acceptsBetaUpdate(host, response, mixed));
    // The pinned provider would also accept the legacy path alone.
    const legacy = { ...parsed, files: [] };
    assert.strictEqual(provider.resolveFiles(legacy)[0]?.url.href, source.url + file.url);
    assert.isFalse(acceptsBetaUpdate(host, response, legacy));
  });

  it("rejects a base path that makes the Mac updater discard the Intel ZIP", () => {
    const url = source.url + "arm64/";
    const intel = { ...file, url: zip(version, "x64") };
    const resolved = [{ url: new URL(intel.url, url), info: intel }];
    assert.deepStrictEqual(MacSelection.filter(resolved, false), []);
    assert.isFalse(
      acceptsBetaUpdate(
        { ...host, arch: "x64", source: { ...source, url } },
        { ...response, url: url + "trial-mac.yml" },
        { ...info, files: [intel] },
      ),
    );
  });

  it("takes the architecture from the host and allows a matching ZIP without legacy aliases", () => {
    assert.isTrue(acceptsBetaUpdate(host, response, info));
    const intel = { ...info, files: [{ ...file, url: zip(version, "x64") }] };
    assert.isTrue(acceptsBetaUpdate({ ...host, arch: "x64" }, response, intel));
    assert.isFalse(acceptsBetaUpdate(host, response, intel));
    assert.isFalse(acceptsBetaUpdate({ ...host, arch: "x64" }, response, info));
    assert.isFalse(acceptsBetaUpdate({ ...host, arch: "ia32" }, response, info));
  });

  it("uses ADR 0005 ordering independently of the private channel", () => {
    const offer = (running: string, offered: string) =>
      acceptsBetaUpdate({ ...host, running }, response, {
        ...info,
        version: offered,
        files: [{ ...file, url: zip(offered) }],
      });
    const nightly = "1.0.10-nightly.20261214.9";
    assert.isTrue(offer(nightly, "1.0.10-nightly.20261214.10"));
    assert.isTrue(offer(nightly, version));
    assert.isFalse(offer(version, nightly));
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
      assert.isFalse(acceptsBetaUpdate({ ...host, source: bad }, response, info));
    }
    for (const channel of [
      "",
      "latest",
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
        ),
        channel,
      );
    }
    for (const url of [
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
          { ...response, url: url + "trial-mac.yml" },
          info,
        ),
        url,
      );
    }
    for (const url of [
      "https://updates.example.test.evil.test/mac/trial-mac.yml",
      "https://updates.example.test/trial-mac.yml",
      source.url + "nightly-mac.yml",
      source.url + "trial.yml",
      response.url + "?other",
      response.url + "#other",
    ]) {
      assert.isFalse(acceptsBetaUpdate(host, { ...response, url }, info), url);
    }
    assert.isFalse(acceptsBetaUpdate(host, { ...response, redirected: true }, info));
    assert.isFalse(acceptsBetaUpdate(host, { url: response.url }, info));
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
        acceptsBetaUpdate(host, response, { ...info, files: [{ ...file, url }] }),
        url,
      );
    }
    assert.isFalse(acceptsBetaUpdate(host, response, null));
    for (const bad of [
      { version: null },
      { files: [] },
      { files: [file, file] },
      { files: [dmg] },
      { files: [file, { ...file, url: zip(version, "x64") }] },
      { path: file.url },
      { sha512 },
      { path: dmg.url, sha512 },
      { path: file.url, sha512: btoa("b".repeat(64)) },
      { packages: {} },
      { channel: "nightly" },
      { url: source.url },
      { releaseDate: "no" },
    ]) {
      assert.isFalse(acceptsBetaUpdate(host, response, { ...info, ...bad }));
    }
    for (const bad of [
      { sha512: undefined },
      { sha512: "short" },
      { sha512: btoa("a".repeat(63)) },
      { sha512: "A".repeat(85) + "B==" },
      { sha2: "other" },
      { size: 0 },
      { size: 1.1 },
      { size: Number.MAX_SAFE_INTEGER + 1 },
      { arch: "x64" },
      { blockMapSize: 1 },
    ]) {
      assert.isFalse(acceptsBetaUpdate(host, response, { ...info, files: [{ ...file, ...bad }] }));
    }
  });
});
