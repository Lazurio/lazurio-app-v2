import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { betaUpdateRefusal } from "./BetaUpdateGuard.ts";

const SIGNED_BETA_PACKAGE = JSON.stringify({
  name: "lazurio-app-beta",
  lazurioIdentity: "macos-beta",
  macSelfUpdate: true,
});

const GENERIC_PRIVATE_FEED_YML = [
  "provider: generic",
  "url: https://updates-beta.lazurio.test/mac/",
  "updaterCacheDirName: lazurio-app-beta-updater",
  "",
].join("\n");

describe("BetaUpdateGuard", () => {
  it("refuses unsigned bundles, missing/invalid metadata, public GitHub feeds, tokens, shared cache, and unapproved sources", () => {
    const refusedCases: ReadonlyArray<{
      readonly label: string;
      readonly packageJson?: string;
      readonly appUpdateYml?: Option.Option<string>;
      readonly expectedReason: string;
    }> = [
      {
        label: "non-beta identity in package.json",
        packageJson: JSON.stringify({ name: "lazurio-app", macSelfUpdate: true }),
        expectedReason: "invalid-identity",
      },
      {
        label: "unsigned bundle",
        packageJson: JSON.stringify({ name: "lazurio-app-beta", lazurioIdentity: "macos-beta" }),
        expectedReason: "unsigned-bundle",
      },
      {
        label: "missing app-update.yml",
        appUpdateYml: Option.none(),
        expectedReason: "missing-update-config",
      },
      {
        label: "duplicate keys in app-update.yml",
        appUpdateYml: Option.some(
          `${GENERIC_PRIVATE_FEED_YML}url: https://other.example.com/mac/\n`,
        ),
        expectedReason: "invalid-update-config",
      },
      {
        label: "public Alpha GitHub feed",
        appUpdateYml: Option.some(
          "provider: github\nowner: Lazurio\nrepo: lazurio-app\nupdaterCacheDirName: lazurio-app-beta-updater\n",
        ),
        expectedReason: "non-generic-provider",
      },
      {
        label: "public v2 GitHub feed",
        appUpdateYml: Option.some(
          "provider: github\nowner: Lazurio\nrepo: lazurio-app-v2\nupdaterCacheDirName: lazurio-app-beta-updater\n",
        ),
        expectedReason: "non-generic-provider",
      },
      {
        label: "embedded token field",
        appUpdateYml: Option.some(`${GENERIC_PRIVATE_FEED_YML}token: example_token_value\n`),
        expectedReason: "unexpected-feed-fields",
      },
      {
        label: "shared Alpha updater cache",
        appUpdateYml: Option.some(
          GENERIC_PRIVATE_FEED_YML.replace(
            "updaterCacheDirName: lazurio-app-beta-updater",
            "updaterCacheDirName: lazurio-app-updater",
          ),
        ),
        expectedReason: "invalid-cache-dir",
      },
      {
        label: "plain HTTP URL",
        appUpdateYml: Option.some(
          GENERIC_PRIVATE_FEED_YML.replace(
            "https://updates-beta.lazurio.test/mac/",
            "http://updates-beta.lazurio.test/mac/",
          ),
        ),
        expectedReason: "invalid-feed-url",
      },
      {
        label: "URL with credentials",
        appUpdateYml: Option.some(
          GENERIC_PRIVATE_FEED_YML.replace(
            "https://updates-beta.lazurio.test/mac/",
            "https://user:pass@updates-beta.lazurio.test/mac/",
          ),
        ),
        expectedReason: "invalid-feed-url",
      },
      {
        label: "URL with query string",
        appUpdateYml: Option.some(
          GENERIC_PRIVATE_FEED_YML.replace(
            "https://updates-beta.lazurio.test/mac/",
            "https://updates-beta.lazurio.test/mac/?token=secret",
          ),
        ),
        expectedReason: "invalid-feed-url",
      },
      {
        label: "URL with explicit port",
        appUpdateYml: Option.some(
          GENERIC_PRIVATE_FEED_YML.replace(
            "https://updates-beta.lazurio.test/mac/",
            "https://updates-beta.lazurio.test:8443/mac/",
          ),
        ),
        expectedReason: "invalid-feed-url",
      },
      {
        label: "GitHub host under generic provider",
        appUpdateYml: Option.some(
          GENERIC_PRIVATE_FEED_YML.replace(
            "https://updates-beta.lazurio.test/mac/",
            "https://github.com/Lazurio/lazurio-app-v2/releases/latest/download/",
          ),
        ),
        expectedReason: "disallowed-host",
      },
      {
        label: "GitHub usercontent host under generic provider",
        appUpdateYml: Option.some(
          GENERIC_PRIVATE_FEED_YML.replace(
            "https://updates-beta.lazurio.test/mac/",
            "https://release-assets.githubusercontent.com/mac/",
          ),
        ),
        expectedReason: "disallowed-host",
      },
      {
        label: "localhost under generic provider",
        appUpdateYml: Option.some(
          GENERIC_PRIVATE_FEED_YML.replace(
            "https://updates-beta.lazurio.test/mac/",
            "https://localhost/mac/",
          ),
        ),
        expectedReason: "disallowed-host",
      },
      {
        label: "IPv6 loopback under generic provider",
        appUpdateYml: Option.some(
          GENERIC_PRIVATE_FEED_YML.replace(
            "https://updates-beta.lazurio.test/mac/",
            "https://[::1]/mac/",
          ),
        ),
        expectedReason: "disallowed-host",
      },
      {
        label: "IPv4 loopback under generic provider",
        appUpdateYml: Option.some(
          GENERIC_PRIVATE_FEED_YML.replace(
            "https://updates-beta.lazurio.test/mac/",
            "https://127.0.0.1/mac/",
          ),
        ),
        expectedReason: "disallowed-host",
      },
      {
        label: "valid generic private feed stays off while no approved private source exists in K1",
        appUpdateYml: Option.some(GENERIC_PRIVATE_FEED_YML),
        expectedReason: "no-approved-private-source",
      },
    ];

    for (const testCase of refusedCases) {
      assert.strictEqual(
        betaUpdateRefusal({
          packageJson: testCase.packageJson ?? SIGNED_BETA_PACKAGE,
          appUpdateYml: testCase.appUpdateYml ?? Option.some(GENERIC_PRIVATE_FEED_YML),
        }),
        testCase.expectedReason,
        testCase.label,
      );
    }
  });
});
