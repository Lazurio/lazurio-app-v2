import { assert, describe, it } from "@effect/vitest";

import { restrictPreview, previewObserver } from "./Session.ts";

describe("preview-only session policy", () => {
  it("denies permission requests, downloads and non-local requests before loading", () => {
    const results: boolean[] = [];
    restrictPreview({
      webRequest: {
        onBeforeRequest: (check) => {
          for (const url of [
            "lazurio-app://shell/index.html",
            "https://example.invalid/",
            "file:///index.html",
          ]) {
            check({ url, method: "GET", resourceType: "mainFrame" }, ({ cancel }) =>
              results.push(cancel),
            );
          }
        },
      },
      setPermissionCheckHandler: (check) => results.push(check()),
      setPermissionRequestHandler: (ask) => ask(null, "media", (allowed) => results.push(allowed)),
      on: (event, handler) => {
        assert.strictEqual(event, "will-download");
        handler({ preventDefault: () => results.push(true) });
      },
    });
    assert.deepStrictEqual(results, [false, true, true, false, false, true]);
  });

  it("never delegates refused URLs to the system browser", () => {
    assert.isUndefined(previewObserver.openExternally("https://example.invalid/"));
  });
});
