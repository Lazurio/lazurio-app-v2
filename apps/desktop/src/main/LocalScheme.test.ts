import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type * as Electron from "electron";

import { chatBundleContentSecurityPolicy, serveAsset, serveChatBundle } from "./LocalScheme.ts";

const SAMPLE_HASHES = [
  "sha256-kQQukOWY52YTDT9vVm/Fa2ynB5Tblvn2R/MIUVyyt+Y=",
  "sha256-x5+4NvzyVMgn7/N/JAsse02vaxf3BFR+Lxrb8Mez7Do=",
] as const;

describe("LocalScheme", () => {
  it.effect(
    "serves root index.html and pinned script-hash CSP strictly on the dedicated chat session",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "local-scheme-chat-" });
        yield* fs.makeDirectory(path.join(dir, "assets"), { recursive: true });
        yield* fs.writeFileString(
          path.join(dir, "index.html"),
          "<!doctype html><title>Lazurio Chat</title>",
        );
        yield* fs.writeFileString(path.join(dir, "assets", "app.js"), "console.log('ok');");

        let handler: ((request: Request) => Promise<Response>) | undefined;
        let unhandledScheme: string | undefined;
        const fakeSession = {
          protocol: {
            handle: (_scheme: string, fn: (request: Request) => Promise<Response>) => {
              handler = fn;
            },
            unhandle: (scheme: string) => {
              unhandledScheme = scheme;
            },
          },
        } as unknown as Electron.Session;

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* serveChatBundle(dir, {
              session: fakeSession,
              inlineScriptHashes: SAMPLE_HASHES,
              fixtures: false,
            });
            if (handler === undefined) {
              assert.fail("expected LocalScheme handler to register");
            }
            const invoke = handler;
            const expectedCsp = chatBundleContentSecurityPolicy(SAMPLE_HASHES);

            const rootResp = yield* Effect.promise(() =>
              invoke(new Request("lazurio-app://shell/")),
            );
            assert.strictEqual(rootResp.status, 200);
            assert.strictEqual(rootResp.headers.get("Content-Security-Policy"), expectedCsp);
            assert.include(
              expectedCsp,
              "script-src 'self' 'wasm-unsafe-eval' 'sha256-kQQukOWY52YTDT9vVm/Fa2ynB5Tblvn2R/MIUVyyt+Y=' 'sha256-x5+4NvzyVMgn7/N/JAsse02vaxf3BFR+Lxrb8Mez7Do='",
            );
            assert.notInclude(expectedCsp, "script-src 'self' 'unsafe-inline'");
            assert.notInclude(expectedCsp, "script-src 'self' lazurio-app:");
            assert.include(expectedCsp, "connect-src 'self' lazurio-app:");
            assert.notInclude(expectedCsp, "https:");
            assert.notInclude(expectedCsp, "wss:");
            assert.include(yield* Effect.promise(() => rootResp.text()), "Lazurio Chat");

            // Hash-routed desktop bundle has no SPA fallback: unknown paths return 404.
            const unknownRoute = yield* Effect.promise(() =>
              invoke(new Request("lazurio-app://shell/settings/general")),
            );
            assert.strictEqual(unknownRoute.status, 404);

            // Missing static asset returns 404.
            const missingAsset = yield* Effect.promise(() =>
              invoke(new Request("lazurio-app://shell/assets/missing.js")),
            );
            assert.strictEqual(missingAsset.status, 404);

            // Path traversal is refused.
            const traversal = yield* Effect.promise(() =>
              invoke(new Request("lazurio-app://shell/%2e%2e/secret.txt")),
            );
            assert.strictEqual(traversal.status, 404);
          }),
        );

        assert.strictEqual(unhandledScheme, "lazurio-app");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps SPA fallback disabled for shell dist-ui serveAsset", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "local-scheme-ui-" });
      yield* fs.writeFileString(path.join(dir, "index.html"), "<!doctype html><title>UI</title>");

      const missingRoute = yield* serveAsset(
        new Request("lazurio-app://shell/settings/general"),
        dir,
        false,
      );
      assert.strictEqual(missingRoute.status, 404);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
