// End-to-end: with Native Chat the top bar also draws the Environment switcher and the right
// panel's toggle. From 390 to 800 px, in CS and EN, while the strip's label offers the network's
// sign-in, the bar never overflows, the strip keeps a 96 px tab, and "?", Copy, the switcher and
// the toggle stay in reach (narrow-layout.e2e.test.ts holds the same without Native Chat).
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server plays Lazurio Auth.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolving the desktop app path on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron } from "playwright-core";

import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let authServer: NodeHttp.Server;
let issuer = "";

const listen = async (server: NodeHttp.Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  return address.port;
};

const environment = (id: string, slug: string) => ({
  id,
  kind: "work",
  baseHost: `${slug}.e2e.lazurio.io`,
  apps: ["launchpad", "t3code"],
  state: "active",
});

beforeAll(async () => {
  authServer = NodeHttp.createServer((request, response) => {
    const url = new URL(request.url ?? "/", issuer);
    if (url.pathname.endsWith("/.well-known/openid-configuration")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
          token_endpoint: `${issuer}/protocol/openid-connect/token`,
          revocation_endpoint: `${issuer}/protocol/openid-connect/revoke`,
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });
  issuer = `http://127.0.0.1:${await listen(authServer)}/realms/workspace`;
});

afterAll(async () => {
  authServer?.closeAllConnections();
  await new Promise<void>((resolve) => authServer?.close(() => resolve()));
});

describe("the unified top bar with Native Chat in a narrow window", () => {
  it("keeps the strip's tab, ?, Copy, the switcher and the panel's toggle in reach from 390 to 800 px in CS and EN", async () => {
    const widths: Array<number> = [559];
    for (let width = 390; width <= 800; width += 10) widths.push(width);
    for (const locale of [
      { lang: "cs", envLang: "cs_CZ.UTF-8" },
      { lang: "en", envLang: "en_US.UTF-8" },
    ] as const) {
      const userData = temporaryUserData();
      const env = { ...process.env };
      delete env["ELECTRON_RUN_AS_NODE"];
      const app = await _electron.launch({
        args: [
          NodePath.resolve(import.meta.dirname, ".."),
          `--lang=${locale.lang}`,
          "--show-native-chat",
        ],
        chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
        env: {
          ...env,
          LANG: locale.envLang,
          LC_ALL: locale.envLang,
          LAZURIO_APP_E2E: "true",
          LAZURIO_APP_E2E_USER_DATA: userData,
          LAZURIO_APP_E2E_NETWORK_MISSING: "true",
          LAZURIO_APP_E2E_AUTH_ISSUER: issuer,
          LAZURIO_APP_NATIVE_CHAT: "true",
          LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
            environment("00000000-0000-4000-8000-0000000e0001", "env-a"),
            environment("00000000-0000-4000-8000-0000000e0002", "env-b"),
          ]),
        },
      });
      try {
        await app.firstWindow();
        const bar = await localPage(app, "view=unified-topbar");
        await bar.locator('[data-action="environment-switcher"]').waitFor({ state: "visible" });
        await bar.locator('[data-action="panel-toggle"]').waitFor({ state: "visible" });
        await bar.locator('[data-action="networks-sign-in"]').click();
        await bar
          .locator('[data-strip-label="network"] [data-action="networks-copy-sign-in"]')
          .waitFor({ state: "visible" });
        for (const width of widths) {
          await app.evaluate(({ BaseWindow }, nextWidth) => {
            for (const window of BaseWindow.getAllWindows()) {
              window.setMinimumSize(100, 100);
              window.setContentSize(nextWidth, 760);
            }
          }, width);
          await bar.waitForFunction((want) => document.documentElement.clientWidth === want, width);
          const measured = await bar.evaluate(() => {
            const reached = (selector: string) => {
              const element = document.querySelector<HTMLElement>(selector);
              if (element === null) return false;
              const at = element.getBoundingClientRect();
              const hit = document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2);
              return (
                hit !== null &&
                element.contains(hit) &&
                at.left >= 0 &&
                at.right <= window.innerWidth
              );
            };
            const doc = document.documentElement;
            return {
              overflow: doc.scrollWidth > doc.clientWidth,
              tab:
                (document.querySelector(".tabs__strip")?.getBoundingClientRect().width ?? 0) >= 96,
              help: reached('[data-action="status-bubble"]'),
              copy: reached('[data-strip-label="network"] [data-action="networks-copy-sign-in"]'),
              switcher: reached('[data-action="environment-switcher"]'),
              toggle: reached('[data-action="panel-toggle"]'),
            };
          });
          assert.deepStrictEqual(
            measured,
            {
              overflow: false,
              tab: true,
              help: true,
              copy: true,
              switcher: true,
              toggle: true,
            },
            `${locale.lang} ${width}`,
          );
        }
      } finally {
        await app.close();
        removeUserData(userData);
      }
    }
  });
});
