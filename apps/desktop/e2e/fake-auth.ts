// Shared local loopback OIDC fake Lazurio Auth server for Electron E2E tests (synthetic only).
// Tests sign in through the app's real AuthClient flow (`signInElsewhere` / `finishSignInElsewhere`)
// with zero auth bypasses in product code.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain loopback HTTP server plays Lazurio Auth in E2E.
import * as NodeHttp from "node:http";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { assert } from "@effect/vitest";
import type { ElectronApplication } from "playwright-core";

import { chatPartitionFor } from "../src/main/NativeChatView.ts";
import { localPage } from "./local-page.ts";

const pollUntil = <T>(
  check: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<T> =>
  Effect.runPromise(
    Effect.gen(function* () {
      let last: T | undefined;
      const found = yield* Effect.gen(function* () {
        for (;;) {
          const value = yield* Effect.promise(check);
          last = value;
          if (predicate(value)) return value;
          yield* Effect.sleep(Duration.millis(50));
        }
      }).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
      if (Option.isSome(found)) return found.value;
      return yield* Effect.die(
        new Error(`fake-auth timed out waiting for ${label} (last=${String(last)})`),
      );
    }),
  );

const DIRECTORY_SCOPE = "lazurio-network-directory";

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

const readBody = (request: NodeHttp.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

const json = (response: NodeHttp.ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

interface SignInControls {
  readonly start: () => Promise<void>;
  readonly finish: (address: string) => Promise<void>;
}

export interface FakeAuthHarness {
  readonly issuer: string;
  readonly setRefreshStatus: (status: 200 | 400 | 401 | 503) => void;
  readonly partitionFor: (subject?: string) => string;
  readonly signIn: (
    running: ElectronApplication,
    subject?: string,
    controls?: SignInControls,
  ) => Promise<string>;
  readonly signOut: (running: ElectronApplication) => Promise<void>;
  readonly waitForChatMounted: (running: ElectronApplication, partition: string) => Promise<void>;
  readonly hasChatView: (running: ElectronApplication) => Promise<boolean>;
  readonly close: () => Promise<void>;
}

export const startFakeAuth = async (options?: {
  readonly realmPath?: string;
}): Promise<FakeAuthHarness> => {
  const realmPath = options?.realmPath ?? "/realms/workspace";
  let issuer = "";
  let signIns = 0;
  let currentSubject = "e2e-person";
  let refreshStatus: 200 | 400 | 401 | 503 = 200;
  const nonces = new Map<string, string>();
  const refreshSubjects = new Map<string, string>();

  const idToken = (sub: string, nonce: string) =>
    [
      segment({ alg: "none", typ: "JWT" }),
      segment({
        iss: issuer,
        aud: "lazurio-app",
        azp: "lazurio-app",
        sub,
        name: sub,
        nonce,
        iat: 1_600_000_000,
        exp: 4_102_444_800,
      }),
      "",
    ].join(".");

  const accessToken = (sub: string, scope: string) =>
    [
      segment({ alg: "none", typ: "JWT" }),
      segment({
        iss: issuer,
        aud: scope.includes(" ") ? "account" : scope,
        azp: "lazurio-app",
        sub,
        scope,
        iat: 1_600_000_000,
        exp: 4_102_444_800,
      }),
      "",
    ].join(".");

  const serve = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    const url = new URL(request.url ?? "/", issuer);
    const path = url.pathname.replace(new URL(issuer).pathname, "");
    const body = await readBody(request);
    switch (`${request.method} ${path}`) {
      case "GET /.well-known/openid-configuration":
        return json(response, 200, {
          issuer,
          authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
          token_endpoint: `${issuer}/protocol/openid-connect/token`,
          revocation_endpoint: `${issuer}/protocol/openid-connect/revoke`,
        });
      case "GET /protocol/openid-connect/auth": {
        signIns += 1;
        const back = new URL(url.searchParams.get("redirect_uri") ?? "");
        const code = `code-${signIns}`;
        nonces.set(code, url.searchParams.get("nonce") ?? "");
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state") ?? "");
        back.searchParams.set("iss", issuer);
        response.writeHead(302, { location: back.toString() });
        response.end();
        return;
      }
      case "POST /protocol/openid-connect/token": {
        const form = new URLSearchParams(body);
        const grantType = form.get("grant_type") ?? "";
        if (grantType === "refresh_token") {
          if (refreshStatus === 503) {
            return json(response, 503, { error: "temporarily_unavailable" });
          }
          if (refreshStatus === 400 || refreshStatus === 401) {
            return json(response, refreshStatus, { error: "invalid_grant" });
          }
          const presented = form.get("refresh_token") ?? "";
          const sub = refreshSubjects.get(presented) ?? currentSubject;
          const scope =
            form.get("scope") ??
            `openid lazurio-device-entry ${DIRECTORY_SCOPE} lazurio-native-chat-pairing`;
          const nextRefresh = `refresh-${++signIns}`;
          refreshSubjects.set(nextRefresh, sub);
          return json(response, 200, {
            access_token: accessToken(sub, scope),
            token_type: "Bearer",
            expires_in: 300,
            refresh_token: nextRefresh,
            scope,
          });
        }
        const nonce = nonces.get(form.get("code") ?? "");
        const scope =
          form.get("scope") ??
          `openid lazurio-device-entry ${DIRECTORY_SCOPE} lazurio-native-chat-pairing`;
        const refreshToken = `refresh-${signIns}`;
        refreshSubjects.set(refreshToken, currentSubject);
        return json(response, 200, {
          ...(grantType === "authorization_code" && nonce !== undefined
            ? { id_token: idToken(currentSubject, nonce) }
            : {}),
          access_token: accessToken(currentSubject, scope),
          token_type: "Bearer",
          expires_in: 300,
          refresh_token: refreshToken,
          scope,
        });
      }
      case "POST /protocol/openid-connect/revoke":
        response.writeHead(200);
        response.end();
        return;
      case "GET /lazurio-network-directory/networks":
        return json(response, 503, { error: "network_directory_unavailable" });
      default:
        response.writeHead(404);
        response.end();
    }
  };

  const server = NodeHttp.createServer((request, response) => {
    serve(request, response).catch(() => {
      response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no loopback port");
  issuer = `http://127.0.0.1:${address.port}${realmPath}`;

  const bar = (running: ElectronApplication) => localPage(running, "view=unified-topbar");
  const accountOf = async (running: ElectronApplication) =>
    (await (await bar(running)).evaluate(() => window.lazurio.status())).account;

  const hasChatView = (running: ElectronApplication): Promise<boolean> =>
    running.evaluate(({ BaseWindow, session }) =>
      BaseWindow.getAllWindows()
        .flatMap((win) => win.contentView.children)
        .some(
          (child) =>
            "webContents" in child &&
            (child as Electron.WebContentsView).webContents.session !== session.defaultSession &&
            (child as Electron.WebContentsView).webContents
              .getURL()
              .startsWith("lazurio-app://shell/"),
        ),
    );

  const waitForChatMounted = async (running: ElectronApplication, partition: string) => {
    await pollUntil(
      () =>
        running.evaluate(({ BaseWindow, session }, expectedPartition) => {
          const targetSession = session.fromPartition(expectedPartition);
          return BaseWindow.getAllWindows()
            .flatMap((win) => win.contentView.children)
            .some(
              (child) =>
                "webContents" in child &&
                (child as Electron.WebContentsView).webContents.session === targetSession &&
                !(child as Electron.WebContentsView).webContents.isLoading() &&
                (child as Electron.WebContentsView).webContents
                  .getURL()
                  .startsWith("lazurio-app://shell/"),
            );
        }, partition),
      (mounted) => mounted,
      `chat mounted in ${partition}`,
    );
  };

  return {
    issuer,
    setRefreshStatus: (status) => {
      refreshStatus = status;
    },
    partitionFor: (subject = "e2e-person") => chatPartitionFor({ issuer, subject }),
    signIn: async (running, subject = "e2e-person", controls) => {
      currentSubject = subject;
      let resolveOffer!: (url: string) => void;
      const offerReady = new Promise<string>((resolve) => {
        resolveOffer = resolve;
      });
      const onData = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        const match = /lazurio-app-e2e sign-in-offered (\S+)/u.exec(text);
        if (match?.[1] !== undefined) resolveOffer(match[1]);
      };
      running.process().stdout?.on("data", onData);
      try {
        const page = await bar(running);
        const doing =
          controls === undefined
            ? page.evaluate(() => window.lazurio.signInElsewhere())
            : controls.start();
        const offerUrl = await Effect.runPromise(
          Effect.promise(() => offerReady).pipe(
            Effect.timeoutOption(Duration.seconds(15)),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.die(new Error("fake-auth timed out waiting for sign-in offer")),
                onSome: Effect.succeed,
              }),
            ),
          ),
        );
        assert.strictEqual(new URL(offerUrl).origin, new URL(issuer).origin);
        // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
        const reply = await fetch(offerUrl, { redirect: "manual" });
        const back = reply.headers.get("location") ?? "";
        assert.strictEqual(new URL(back).hostname, "127.0.0.1");
        if (controls === undefined)
          await page.evaluate((value) => window.lazurio.finishSignInElsewhere(value), back);
        else await controls.finish(back);
        await doing;
        await pollUntil(
          () => accountOf(running),
          (state) => state === "signed-in",
          "signed-in",
        );
      } finally {
        running.process().stdout?.off("data", onData);
      }
      return chatPartitionFor({ issuer, subject });
    },
    signOut: async (running) => {
      await (await bar(running)).evaluate(() => window.lazurio.signOut());
      await pollUntil(
        () => accountOf(running),
        (state) => state === "signed-out",
        "signed-out",
      );
    },
    waitForChatMounted,
    hasChatView,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};
