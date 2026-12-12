import { assert, describe, it } from "@effect/vitest";

import { entersOverview } from "./NetworkDirectory.ts";
import { routePageShown } from "./RemotePageWatch.ts";

describe("routePageShown", () => {
  it("keeps DeviceSwitches and overviewEntered scoped to the main window, never the right panel", () => {
    let shellNames = 0;
    const deviceUrls: Array<string> = [];
    let overviewCount = 0;

    const afterEnv = routePageShown({
      source: "panel",
      url: "https://launchpad.env-work-01.example.lazurio.io/",
      frontPage: "https://launchpad.main.example.lazurio.io/",
      entersOverview,
      onShellNames: () => {
        shellNames += 1;
      },
      onDevicePageShown: (url) => {
        deviceUrls.push(url);
      },
      onOverviewEntered: () => {
        overviewCount += 1;
      },
    });
    assert.strictEqual(afterEnv, "https://launchpad.main.example.lazurio.io/");
    assert.strictEqual(shellNames, 1);
    assert.deepStrictEqual(deviceUrls, []);
    assert.strictEqual(overviewCount, 0);

    const afterOverview = routePageShown({
      source: "panel",
      url: "https://dashboard.lazurio.ai/",
      frontPage: afterEnv,
      entersOverview,
      onShellNames: () => {
        shellNames += 1;
      },
      onDevicePageShown: (url) => {
        deviceUrls.push(url);
      },
      onOverviewEntered: () => {
        overviewCount += 1;
      },
    });
    assert.strictEqual(afterOverview, "https://launchpad.main.example.lazurio.io/");
    assert.strictEqual(shellNames, 2);
    assert.deepStrictEqual(deviceUrls, []);
    assert.strictEqual(overviewCount, 0);
  });

  it("updates DeviceSwitches, frontPage, and overviewEntered for main-window navigations", () => {
    let shellNames = 0;
    const deviceUrls: Array<string> = [];
    let overviewCount = 0;

    const afterMainOverview = routePageShown({
      source: "main",
      url: "https://dashboard.lazurio.ai/",
      frontPage: "https://launchpad.main.example.lazurio.io/",
      entersOverview,
      onShellNames: () => {
        shellNames += 1;
      },
      onDevicePageShown: (url) => {
        deviceUrls.push(url);
      },
      onOverviewEntered: () => {
        overviewCount += 1;
      },
    });
    assert.strictEqual(afterMainOverview, "https://dashboard.lazurio.ai/");
    assert.strictEqual(shellNames, 1);
    assert.deepStrictEqual(deviceUrls, ["https://dashboard.lazurio.ai/"]);
    assert.strictEqual(overviewCount, 1);
  });
});
