import { assert, describe, it } from "@effect/vitest";

import {
  mergeUpdateManifests,
  parseUpdateManifest,
  serializeUpdateManifest,
  type UpdateManifest,
} from "../../../../scripts/lib/update-manifest.ts";
import { matchesBetaNightlyManifest } from "../../scripts/check-beta-manifest.ts";
import { MACOS_BETA_IDENTITY, STANDARD_IDENTITY } from "./AppIdentity.ts";

const version = "1.0.0-nightly.20261215.3";
const releaseDate = "2026-12-15T10:00:00.000Z";
const serialize = (input: UpdateManifest) =>
  serializeUpdateManifest(input, { platformLabel: "macOS" });
const merge = (a: UpdateManifest, b: UpdateManifest) =>
  serialize(mergeUpdateManifests(a, b, "macOS"));

// Measure in-memory files independently of the manifest under test.
const measure = async (arch: "arm64" | "x64", suffix: string, content: string) => {
  const file = new File([content], `Lazurio-App-Beta-${version}-${arch}${suffix}`);
  const hash = await crypto.subtle.digest("SHA-512", await file.arrayBuffer());
  return {
    appId: MACOS_BETA_IDENTITY.appId,
    arch,
    version,
    name: file.name,
    size: file.size,
    sha512: Buffer.from(hash).toString("base64"),
  };
};

const armZip = await measure("arm64", "-mac.zip", "arm zip");
const intelZip = await measure("x64", "-mac.zip", "x64 zip");
const armDmg = await measure("arm64", ".dmg", "arm disk image");
const intelDmg = await measure("x64", ".dmg", "x64 disk image");
const outputs = [armZip, armDmg, intelZip, intelDmg];
const input = (...files: typeof outputs) =>
  parseUpdateManifest(
    serialize({
      version,
      releaseDate,
      extras: {},
      files: files.map(({ name, size, sha512 }) => ({ url: name, size, sha512 })),
    }),
    "nightly-mac.yml",
    "macOS",
  );
const arm64 = { ...input(armZip, armDmg), releaseDate: "2026-12-15T10:01:00.000Z" };
const x64 = input(intelZip, intelDmg);
const pair = { arm64, x64 };
const yaml = merge(arm64, x64);

describe("macOS Beta nightly build outputs", () => {
  it("accepts either merge order, with or without both disk images", () => {
    assert.isTrue(matchesBetaNightlyManifest(version, pair, yaml, outputs.toReversed()));
    assert.isTrue(matchesBetaNightlyManifest(version, pair, merge(x64, arm64), outputs));
    const zips = { arm64: input(armZip), x64: input(intelZip) };
    const merged = merge(zips.arm64, zips.x64);
    assert.isTrue(matchesBetaNightlyManifest(version, zips, merged, [intelZip, armZip]));
    assert.isFalse(matchesBetaNightlyManifest(version, zips, merged, outputs));
  });

  it("rejects collapsed, crossed and mixed inputs even when the ordinary merger succeeds", () => {
    assert.isFalse(
      matchesBetaNightlyManifest(version, { arm64: null, x64 }, serialize(x64), outputs),
    );
    assert.isFalse(
      matchesBetaNightlyManifest(version, { arm64, x64: null }, serialize(arm64), outputs),
    );
    assert.isFalse(matchesBetaNightlyManifest(version, { x64 }, yaml, outputs));
    assert.isFalse(matchesBetaNightlyManifest(version, { arm64 }, yaml, outputs));
    const ordinary = { ...armZip, name: armZip.name.replace("-Beta-", "") };
    for (const inputs of [
      { arm64: { ...arm64, extras: { packages: "other" } }, x64 },
      { arm64: { ...arm64, releaseDate: "invalid" }, x64 },
      { arm64: x64, x64 },
      { arm64, x64: arm64 },
      { arm64: x64, x64: arm64 },
      { arm64: input(ordinary, armDmg), x64 },
      { arm64: input(armZip, ordinary, armDmg), x64 },
      { arm64: input(armZip, armZip, armDmg), x64 },
      { arm64: input(armZip, intelDmg), x64: input(intelZip, armDmg) },
      { arm64: input(armDmg), x64 },
      { arm64, x64: input(intelZip) },
      { arm64: input({ ...armZip, name: armZip.name.replace(version, "1.0.0") }, armDmg), x64 },
    ]) {
      const result = merge(inputs.arm64, inputs.x64);
      assert.isFalse(matchesBetaNightlyManifest(version, inputs, result, outputs));
    }
    assert.equal(merge(x64, x64), serialize(x64));
    assert.equal(merge(input(armZip, armZip, armDmg), x64), merge(input(armZip, armDmg), x64));
  });

  it("binds independent identity, version, architecture, size and digest to every output", async () => {
    const changed = await measure("arm64", "-mac.zip", "bad zip");
    assert.equal(changed.size, armZip.size);
    for (const files of [
      [],
      [armZip, armDmg],
      [...outputs, armZip],
      [armZip, armZip, intelZip, intelDmg],
      [intelZip, intelDmg, armZip, { ...armDmg, size: armDmg.size + 1 }],
      [{ ...armZip, appId: STANDARD_IDENTITY.appId }, armDmg, intelZip, intelDmg],
      [{ ...armZip, arch: "x64" }, armDmg, intelZip, intelDmg],
      [{ ...armZip, version: "1.0.0" }, armDmg, intelZip, intelDmg],
      [changed, armDmg, intelZip, intelDmg],
      [
        { ...armZip, sha512: intelZip.sha512 },
        armDmg,
        { ...intelZip, sha512: armZip.sha512 },
        intelDmg,
      ],
    ])
      assert.isFalse(matchesBetaNightlyManifest(version, pair, yaml, files));
    assert.isFalse(matchesBetaNightlyManifest("1.0.0", pair, yaml, outputs));
    assert.isFalse(
      matchesBetaNightlyManifest(
        version,
        { ...pair, x64: { ...x64, version: "1.0.0" } },
        yaml,
        outputs,
      ),
    );
  });

  it("rejects a replaced result and matching but invalid evidence", () => {
    for (const result of [
      serialize(x64),
      yaml.replace(armZip.sha512, intelZip.sha512),
      yaml.replace(armDmg.name, intelDmg.name),
      yaml.replace(version, "1.0.0"),
      yaml + "path: other.zip\n",
    ]) {
      assert.isFalse(matchesBetaNightlyManifest(version, pair, result, outputs));
    }
    for (const bad of [
      { ...armZip, sha512: "invalid" },
      { ...armZip, size: 0 },
      { ...armZip, sha512: intelZip.sha512 },
    ]) {
      const inputs = { arm64: input(bad, armDmg), x64 };
      assert.isFalse(
        matchesBetaNightlyManifest(version, inputs, merge(inputs.arm64, x64), [
          bad,
          armDmg,
          intelZip,
          intelDmg,
        ]),
      );
    }
  });
});
