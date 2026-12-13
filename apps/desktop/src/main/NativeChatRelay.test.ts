// @effect-diagnostics-next-line nodeBuiltinImport:off - Temporary storage directory for real NativeChatSession integration test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Path helper for temporary storage directory.
import * as NodePath from "node:path";

import { NodeFileSystem, NodePath as EffectNodePath } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { messages } from "../ui/messages.ts";
import type { AuthState } from "./AuthClient.ts";
import { makeCatalog } from "./NativeChatCatalog.ts";
import {
  CHAT_ACTIVE_ENVIRONMENT_CHANNEL,
  CHAT_ENVIRONMENTS_CHANNEL,
  CHAT_OPEN_ENVIRONMENT_CHANNEL,
  CHAT_OPEN_EXTERNAL_CHANNEL,
  CHAT_SOCKET_OPEN_CHANNEL,
  classifyProxyHttpRoute,
  classifySocketPath,
  FORBIDDEN_PROXY_PATH_PREFIXES,
  isAllowedExternalChatUrl,
  isBlockedProxyResponseMime,
  isForbiddenProxyPath,
  normalizeProxyPathname,
  parseHostedProxyEnvironmentId,
  serveNativeChatRelay,
  VOICE_WS_MAX_BINARY_FRAME_BYTES,
  VOICE_WS_MAX_TEXT_FRAME_BYTES,
  type ChatRelayIpcEvent,
  type ChatRelayIpcHost,
  type ChatRelayMessagePort,
} from "./NativeChatRelay.ts";
import {
  make as makeNativeChatSession,
  NativeChatSessionError,
  type ActiveChatGrant,
  type CredentialInvalidationEvent,
} from "./NativeChatSession.ts";
import {
  generateDpopKeyPair,
  NativeChatTransportError,
  type AuthenticatedHttpRequest,
  type AuthenticatedHttpResponse,
  type NativeChatTransportShape,
  type NativeChatWebSocket,
  type NativeChatWebSocketClose,
  type NativeChatWebSocketPayload,
  type WebSocketTicketUse,
} from "./NativeChatTransport.ts";
import type { ChatIpcEvent, ChatIpcFrame } from "./NativeChatView.ts";
import type { Keystore } from "./NodeKeys.ts";

const ENV_ID = "00000000-0000-4000-8000-0000000e0001";
const ENV_ORIGIN = `lazurio-app://${ENV_ID}.env`;

const makeMainFrame = (url: string): ChatIpcFrame => {
  const frame: { url: string; top: ChatIpcFrame | null; parent: ChatIpcFrame | null } = {
    url,
    top: null,
    parent: null,
  };
  frame.top = frame;
  return frame;
};

const makeFakePort = () => {
  const fromMain: Array<unknown> = [];
  let messageListener: ((data: unknown) => void) | undefined;
  let closeListener: (() => void) | undefined;
  let closed = false;
  let waitCloseResolve: (() => void) | undefined;
  let waitOpenResolve: (() => void) | undefined;
  const openedPromise = new Promise<void>((resolve) => {
    waitOpenResolve = resolve;
  });
  const closedPromise = new Promise<void>((resolve) => {
    waitCloseResolve = resolve;
  });

  const port: ChatRelayMessagePort = {
    postMessage: (message) => {
      fromMain.push(message);
      if (
        typeof message === "object" &&
        message !== null &&
        (message as { type?: unknown }).type === "open"
      ) {
        waitOpenResolve?.();
      }
    },
    onMessage: (listener) => {
      messageListener = listener;
    },
    onClose: (listener) => {
      closeListener = listener;
    },
    start: () => {},
    close: () => {
      if (closed) return;
      closed = true;
      waitCloseResolve?.();
      closeListener?.();
    },
  };

  return {
    port,
    fromMain,
    openedPromise,
    closedPromise,
    sendFromRenderer: (data: unknown) => messageListener?.(data),
    isClosed: () => closed,
  };
};

const makeFakeRelayIpc = () => {
  const handlers = new Map<string, (event: ChatIpcEvent, argument: unknown) => Promise<unknown>>();
  const portHandlers = new Map<string, (event: ChatRelayIpcEvent, argument: unknown) => void>();
  const messageHandlers = new Map<string, (event: ChatIpcEvent, argument: unknown) => void>();
  const ipc: ChatRelayIpcHost = {
    handle: (channel, listener) => {
      handlers.set(channel, listener);
    },
    removeHandler: (channel) => {
      handlers.delete(channel);
    },
    onMessagePort: (channel, listener) => {
      portHandlers.set(channel, listener);
      return () => {
        portHandlers.delete(channel);
      };
    },
    onMessage: (channel, listener) => {
      messageHandlers.set(channel, listener);
      return () => {
        messageHandlers.delete(channel);
      };
    },
  };
  return { ipc, handlers, portHandlers, messageHandlers };
};

describe("NativeChatRelay route policy and forbidden path guards", () => {
  it("blocks every single forbidden auth/oauth/lazurio/peer-link/t3-connect/connect path and traversal variant", () => {
    assert.deepStrictEqual(
      [...FORBIDDEN_PROXY_PATH_PREFIXES],
      [
        "/api/auth",
        "/oauth",
        "/.lazurio",
        "/api/peer-link",
        "/api/t3-connect",
        "/api/connect",
        "/.well-known/oauth-",
      ],
    );

    // Every forbidden prefix and nested subpath must be rejected by both isForbiddenProxyPath and classifyProxyHttpRoute.
    const forbiddenPaths = [
      "/api/auth",
      "/api/auth/session",
      "/api/auth/websocket-ticket",
      "/api/auth/websocket-ticket/rpc",
      "/api/auth/websocket-ticket/media",
      "/api/auth/clients/revoke",
      "/api/auth/pairing-token",
      "/API/AUTH/session",
      "/oauth",
      "/oauth/token",
      "/oauth/mcp/token",
      "/OAuth/token",
      "/.lazurio",
      "/.lazurio/native/chat/pairing",
      "/.lazurio/shell.js",
      "/api/peer-link",
      "/api/peer-link/client-pairing",
      "/api/t3-connect",
      "/api/t3-connect/health",
      "/api/t3-connect/mint-credential",
      "/api/connect",
      "/api/connect/link-proof",
      "/api/connect/relay-config",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server",
    ];

    for (const path of forbiddenPaths) {
      assert.isTrue(isForbiddenProxyPath(path), `expected forbidden: ${path}`);
      for (const method of ["GET", "POST", "PUT", "DELETE"] as const) {
        const decision = classifyProxyHttpRoute(method, path);
        assert.isFalse(decision.allowed, `${method} ${path} must be refused`);
        if (!decision.allowed) {
          assert.strictEqual(decision.reason, "forbidden-path", `${method} ${path}`);
        }
      }
    }

    // Traversal, backslashes, double slashes, NULs, and percent-encoded tricks fail normalization.
    for (const invalidPath of [
      "/api/orchestration/../auth/session",
      "/api/voice/%2e%2e/auth/session",
      "/api/auth%2fsession",
      "/api/auth\\session",
      "//api/auth/session",
      "/api/voice/status\0",
      "relative/path",
    ]) {
      assert.isTrue(Option.isNone(normalizeProxyPathname(invalidPath)), invalidPath);
      assert.isTrue(isForbiddenProxyPath(invalidPath), invalidPath);
      const decision = classifyProxyHttpRoute("GET", invalidPath);
      assert.isFalse(decision.allowed, invalidPath);
    }
  });

  it("allowlists only EnvironmentHttpApi + asset/attachment/voice routes with bounded request limits", () => {
    const allowedCases: ReadonlyArray<readonly [string, string, number]> = [
      ["GET", "/.well-known/t3/environment", 0],
      ["GET", "/api/orchestration/shell", 0],
      ["GET", "/api/orchestration/threads/thread-1", 0],
      ["GET", "/api/orchestration/threads/thread-1/history", 0],
      ["GET", "/api/projects", 0],
      ["POST", "/api/projects/mutate", 2 * 1024 * 1024],
      ["POST", "/api/pull-requests/diff", 1024 * 1024],
      ["GET", "/api/assets/signed/image.png", 0],
      ["PUT", "/api/attachments/upload/att-1", 20 * 1024 * 1024],
      ["GET", "/api/voice/status", 0],
      ["POST", "/api/voice/transcribe", 20 * 1024 * 1024],
      ["POST", "/api/voice/cloud/openai/transcribe", 20 * 1024 * 1024],
      ["POST", "/api/voice/cloud/openai/key", 1024 * 1024],
      ["POST", "/api/voice/post-process", 2 * 1024 * 1024],
    ];
    for (const [method, path, expectedMaxReq] of allowedCases) {
      const decision = classifyProxyHttpRoute(method, path);
      assert.isTrue(decision.allowed, `${method} ${path} should be allowed`);
      if (decision.allowed) {
        assert.strictEqual(decision.policy.maxRequestBytes, expectedMaxReq, `${method} ${path}`);
      }
    }

    // Wrong methods and unknown paths fail closed.
    assert.isFalse(classifyProxyHttpRoute("POST", "/.well-known/t3/environment").allowed);
    assert.isFalse(classifyProxyHttpRoute("DELETE", "/api/orchestration/shell").allowed);
    assert.isFalse(classifyProxyHttpRoute("GET", "/api/unknown/route").allowed);
    assert.isFalse(classifyProxyHttpRoute("GET", "/api/device/stream").allowed);
    assert.isFalse(classifyProxyHttpRoute("GET", "/api/preview/stream").allowed);
  });

  it("blocks executable MIME types, allows only /ws and /ws/voice sockets, and validates external URLs", () => {
    for (const badMime of [
      "text/html",
      "text/html; charset=utf-8",
      "application/xhtml+xml",
      "application/javascript",
      "text/javascript; charset=utf-8",
      "application/wasm",
    ]) {
      assert.isTrue(isBlockedProxyResponseMime(badMime), badMime);
    }
    assert.isFalse(isBlockedProxyResponseMime("application/json; charset=utf-8"));
    assert.isFalse(isBlockedProxyResponseMime("image/png"));

    const rpc = classifySocketPath(
      "/ws?wsTicket=leaked&dpop=leaked&clientSurface=desktop&orchestrationProtocol=2",
    );
    assert.isTrue(rpc.allowed);
    if (rpc.allowed) {
      assert.strictEqual(rpc.route.use, "rpc");
      assert.deepStrictEqual(rpc.route.extraQuery, [
        ["clientSurface", "desktop"],
        ["orchestrationProtocol", "2"],
      ]);
    }

    const voice = classifySocketPath("/ws/voice?wsTicket=leaked");
    assert.isTrue(voice.allowed);
    if (voice.allowed) {
      assert.strictEqual(voice.route.use, "media");
      assert.deepStrictEqual(voice.route.extraQuery, []);
      assert.strictEqual(voice.route.maxClientBinaryBytes, VOICE_WS_MAX_BINARY_FRAME_BYTES);
      assert.strictEqual(voice.route.maxClientTextBytes, VOICE_WS_MAX_TEXT_FRAME_BYTES);
    }

    for (const badWs of [
      "/api/device/stream",
      "/api/preview/stream",
      "/api/auth/ws",
      "/ws/../api/auth",
      "/ws/other",
    ]) {
      assert.isFalse(classifySocketPath(badWs).allowed, badWs);
    }

    assert.isTrue(isAllowedExternalChatUrl("https://github.com/Lazurio/lazurio-app-v2"));
    assert.isTrue(isAllowedExternalChatUrl("http://example.com/docs"));
    for (const badUrl of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,hi",
      "lazurio-app://shell/index.html",
      "https://user:pass@example.com/",
      "https://example.com/\r\nX-Injected: 1",
      "",
    ]) {
      assert.isFalse(isAllowedExternalChatUrl(badUrl), badUrl);
    }

    assert.deepStrictEqual(
      parseHostedProxyEnvironmentId(`${ENV_ORIGIN}/api/voice/status`),
      Option.some(ENV_ID),
    );
    assert.isTrue(Option.isNone(parseHostedProxyEnvironmentId("lazurio-app://shell/index.html")));
    assert.isTrue(Option.isNone(parseHostedProxyEnvironmentId("https://example.com/")));
  });
});

describe("NativeChatRelay live HTTP proxy, binary MessagePort WS relay, and 0252 revocation", () => {
  it.effect(
    "enforces forbidden-path 403 with zero upstream calls, MIME/header hardening, binary /ws/voice relay, 0252 teardown, and sender authorization",
    () =>
      Effect.gen(function* () {
        const dpopKeyPair = yield* generateDpopKeyPair();
        const catalog = makeCatalog(
          [
            {
              id: ENV_ID,
              kind: "work",
              baseHost: "env-01.example.lazurio.io",
              apps: ["launchpad", "t3code"],
              state: "active",
            },
          ],
          () => ({ name: "Pracovní stanice", organization: "Ukázková Organizace" }),
        );

        const httpCalls: Array<AuthenticatedHttpRequest> = [];
        const ticketCalls: Array<WebSocketTicketUse> = [];
        const refusals: Array<{ envId: string; generation: number; status: 401 | 403 | 409 }> = [];
        const invalidationListeners = new Set<(event: CredentialInvalidationEvent) => void>();
        const externalOpened: Array<string> = [];

        let nextHttpResponse: AuthenticatedHttpResponse = {
          status: 200,
          contentType: "application/json",
          headers: {
            "content-type": "application/json",
            "set-cookie": "session=NEVER-PASS",
            "content-security-policy": "default-src * 'unsafe-inline'",
            "x-content-type-options": "wrong",
            "access-control-allow-origin": "*",
          },
          body: new TextEncoder().encode(JSON.stringify({ ok: true })),
        };

        const wsSent: Array<NativeChatWebSocketPayload> = [];
        const wsInbox = yield* Queue.unbounded<NativeChatWebSocketPayload>();
        const wsCloseDeferred = yield* Deferred.make<NativeChatWebSocketClose>();
        let wsClosed = false;

        const fakeWs: NativeChatWebSocket = {
          redactedUrl: "wss://t3code.env-01.example.lazurio.io/ws/voice",
          send: (payload) =>
            Effect.sync(() => {
              wsSent.push(payload);
            }),
          messages: Stream.empty,
          frames: Stream.fromQueue(wsInbox),
          close: (code = 1000, reason = "") =>
            Effect.sync(() => {
              if (wsClosed) return;
              wsClosed = true;
              Deferred.doneUnsafe(wsCloseDeferred, Effect.succeed({ code, reason }));
            }),
          awaitClose: Deferred.await(wsCloseDeferred),
        };

        const activeGrant: ActiveChatGrant = {
          target: {
            environmentId: ENV_ID,
            chatOrigin: "https://t3code.env-01.example.lazurio.io",
          },
          accessToken: Redacted.make("real-dpop-access-secret"),
          dpopKeyPair,
          generation: 3,
        };

        const { ipc, handlers, portHandlers, messageHandlers } = makeFakeRelayIpc();

        let listsNone = false;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const relay = yield* serveNativeChatRelay({
              // The catalog can empty (sign-out) and list the same id again (account switch).
              catalog: {
                ...catalog,
                listAvailable: () => (listsNone ? [] : catalog.listAvailable()),
              },
              session: {
                connect: () => Effect.die(new Error("connect not needed while grant is active")),
                getActiveGrant: (envId) =>
                  Effect.succeed(envId === ENV_ID ? Option.some(activeGrant) : Option.none()),
                reportUpstreamRefusal: (envId, generation, status) =>
                  Effect.sync(() => {
                    refusals.push({ envId, generation, status });
                  }),
                onCredentialsInvalidated: (listener) => {
                  invalidationListeners.add(listener);
                  return () => {
                    invalidationListeners.delete(listener);
                  };
                },
              },
              transport: {
                requestAuthenticatedHttp: (_target, _token, _key, request) =>
                  Effect.sync(() => {
                    httpCalls.push(request);
                    return nextHttpResponse;
                  }),
                issueWebSocketTicketFor: (_target, _token, _key, use) =>
                  Effect.sync(() => {
                    ticketCalls.push(use);
                    return {
                      ticket: Redacted.make(`ticket-${use}`),
                      expiresAtMs: 1_800_000_030_000,
                    };
                  }),
                connectWebSocketPath: () =>
                  Effect.succeed(fakeWs) as Effect.Effect<
                    NativeChatWebSocket,
                    NativeChatTransportError
                  >,
              },
              openExternal: async (url) => {
                externalOpened.push(url);
                return true;
              },
              ipc,
            });

            // 1. Every forbidden path returns 403 with zero upstream transport calls (even OPTIONS).
            for (const path of [
              "/api/auth/session",
              "/oauth/token",
              "/.lazurio/native/chat/pairing",
              "/api/peer-link/client-pairing",
              "/api/t3-connect/health",
              "/api/connect/link-proof",
              "/.well-known/oauth-protected-resource",
            ]) {
              const res = yield* Effect.promise(() =>
                relay.handleEnvironmentHttpRequest(new Request(`${ENV_ORIGIN}${path}`)),
              );
              assert.strictEqual(res.status, 403, path);
              const preflight = yield* Effect.promise(() =>
                relay.handleEnvironmentHttpRequest(
                  new Request(`${ENV_ORIGIN}${path}`, { method: "OPTIONS" }),
                ),
              );
              assert.strictEqual(preflight.status, 403, `OPTIONS ${path}`);
            }
            assert.strictEqual(httpCalls.length, 0);

            // 2. Allowed route strips renderer Authorization/Cookie/Origin, sets sandbox + CORS, strips Set-Cookie.
            const okRes = yield* Effect.promise(() =>
              relay.handleEnvironmentHttpRequest(
                new Request(`${ENV_ORIGIN}/.well-known/t3/environment`, {
                  headers: {
                    Authorization: "Bearer lazurio-host",
                    Cookie: "evil=1",
                    Origin: "https://evil.test",
                    Accept: "application/json",
                  },
                }),
              ),
            );
            assert.strictEqual(okRes.status, 200);
            assert.strictEqual(okRes.headers.get("content-security-policy"), "sandbox");
            assert.strictEqual(okRes.headers.get("x-content-type-options"), "nosniff");
            assert.strictEqual(
              okRes.headers.get("access-control-allow-origin"),
              "lazurio-app://shell",
            );
            assert.isNull(okRes.headers.get("set-cookie"));
            assert.strictEqual(httpCalls.length, 1);
            assert.isUndefined(httpCalls[0]?.headers?.["authorization"]);
            assert.isUndefined(httpCalls[0]?.headers?.["cookie"]);
            assert.isUndefined(httpCalls[0]?.headers?.["origin"]);

            // 3. Blocked HTML response MIME fails closed with 415.
            nextHttpResponse = {
              status: 200,
              contentType: "text/html; charset=utf-8",
              headers: { "content-type": "text/html; charset=utf-8" },
              body: new TextEncoder().encode("<script>alert(1)</script>"),
            };
            const htmlRes = yield* Effect.promise(() =>
              relay.handleEnvironmentHttpRequest(
                new Request(`${ENV_ORIGIN}/api/assets/signed/payload.html`),
              ),
            );
            assert.strictEqual(htmlRes.status, 415);

            // 4. Upstream 401 triggers 0252 refusal reporting on the active generation.
            nextHttpResponse = {
              status: 401,
              contentType: "application/json",
              headers: { "content-type": "application/json" },
              body: new TextEncoder().encode('{"error":"revoked"}'),
            };
            const revokedRes = yield* Effect.promise(() =>
              relay.handleEnvironmentHttpRequest(new Request(`${ENV_ORIGIN}/api/projects`)),
            );
            assert.strictEqual(revokedRes.status, 401);
            assert.deepStrictEqual(refusals, [{ envId: ENV_ID, generation: 3, status: 401 }]);

            // 5. Voice /api/voice/transcribe accepts payloads > 2 MiB while /api/projects/mutate rejects them with 413.
            nextHttpResponse = {
              status: 200,
              contentType: "application/json",
              headers: { "content-type": "application/json" },
              body: new TextEncoder().encode('{"text":"ok"}'),
            };
            const threeMib = new Uint8Array(3 * 1024 * 1024);
            const tooBigJson = yield* Effect.promise(() =>
              relay.handleEnvironmentHttpRequest(
                new Request(`${ENV_ORIGIN}/api/projects/mutate`, {
                  method: "POST",
                  body: threeMib,
                }),
              ),
            );
            assert.strictEqual(tooBigJson.status, 413);
            const voiceTranscribe = yield* Effect.promise(() =>
              relay.handleEnvironmentHttpRequest(
                new Request(`${ENV_ORIGIN}/api/voice/transcribe`, {
                  method: "POST",
                  body: threeMib,
                }),
              ),
            );
            assert.strictEqual(voiceTranscribe.status, 200);

            // 6. IPC channels enforce authorizeChatSender and expose exactly 5 channels.
            assert.deepStrictEqual([...handlers.keys()].toSorted(), [
              CHAT_ENVIRONMENTS_CHANNEL,
              CHAT_OPEN_EXTERNAL_CHANNEL,
            ]);
            assert.deepStrictEqual([...portHandlers.keys()], [CHAT_SOCKET_OPEN_CHANNEL]);
            assert.deepStrictEqual([...messageHandlers.keys()], [CHAT_ACTIVE_ENVIRONMENT_CHANNEL]);

            const localMain = makeMainFrame("lazurio-app://shell/index.html");
            const authorizedEvent: ChatIpcEvent = {
              sender: { id: 55, isDestroyed: () => false, mainFrame: localMain },
              senderFrame: localMain,
            };
            const unauthorizedEvent: ChatIpcEvent = {
              sender: { id: 99, isDestroyed: () => false, mainFrame: localMain },
              senderFrame: localMain,
            };

            const sentToView: Array<unknown> = [];
            const sentChannels: Array<string> = [];
            relay.registerChatView({
              id: 55,
              isDestroyed: () => false,
              send: (channel, payload) => {
                sentChannels.push(channel);
                sentToView.push(payload);
              },
            });

            const envHandler = handlers.get(CHAT_ENVIRONMENTS_CHANNEL);
            if (envHandler === undefined) throw new Error("missing envHandler");
            const envList = yield* Effect.promise(() => envHandler(authorizedEvent, undefined));
            assert.deepStrictEqual(envList, [
              {
                environmentId: ENV_ID,
                label: "Pracovní stanice",
                organization: "Ukázková Organizace",
              },
            ]);
            const unauthErr = yield* Effect.flip(
              Effect.tryPromise({
                try: () => envHandler(unauthorizedEvent, undefined).then(() => "ok"),
                catch: (cause) => String(cause),
              }),
            );
            assert.isDefined(unauthErr);

            const openExtHandler = handlers.get(CHAT_OPEN_EXTERNAL_CHANNEL);
            if (openExtHandler === undefined) throw new Error("missing openExtHandler");
            assert.strictEqual(
              yield* Effect.promise(() =>
                openExtHandler(authorizedEvent, { url: "https://example.com" }),
              ),
              true,
            );
            assert.strictEqual(
              yield* Effect.promise(() =>
                openExtHandler(authorizedEvent, { url: "file:///etc/passwd" }),
              ),
              false,
            );
            assert.deepStrictEqual(externalOpened, ["https://example.com"]);

            // 6b. Chat's open thread's Environment: kept only from a registered Chat view and only
            // for a listed id; the app's open request reaches the view only for a listed id.
            const activeHandler = messageHandlers.get(CHAT_ACTIVE_ENVIRONMENT_CHANNEL);
            if (activeHandler === undefined) throw new Error("missing activeHandler");
            let activeChanges = 0;
            const stopActive = relay.onActiveEnvironmentChange(() => {
              activeChanges += 1;
            });
            activeHandler(unauthorizedEvent, { environmentId: ENV_ID });
            assert.isNull(relay.activeEnvironment());
            activeHandler(authorizedEvent, { environmentId: "not-listed" });
            assert.isNull(relay.activeEnvironment());
            activeHandler(authorizedEvent, { environmentId: 42 });
            assert.isNull(relay.activeEnvironment());
            activeHandler(authorizedEvent, { environmentId: ENV_ID });
            assert.strictEqual(relay.activeEnvironment(), ENV_ID);
            activeHandler(authorizedEvent, { environmentId: ENV_ID });
            assert.strictEqual(activeChanges, 1);
            activeHandler(authorizedEvent, { environmentId: null });
            assert.isNull(relay.activeEnvironment());
            assert.strictEqual(activeChanges, 2);
            const openedBefore = sentToView.length;
            relay.openEnvironment("not-listed");
            assert.strictEqual(sentToView.length, openedBefore);
            relay.openEnvironment(ENV_ID);
            assert.deepStrictEqual(sentToView.slice(openedBefore), [ENV_ID]);
            assert.deepStrictEqual(sentChannels.slice(openedBefore), [
              CHAT_OPEN_ENVIRONMENT_CHANNEL,
            ]);
            activeHandler(authorizedEvent, { environmentId: ENV_ID });
            stopActive();

            // 7. Binary /ws/voice MessagePort relay issues `media` ticket, forwards PCM, and tears down on 0252 invalidation.
            const socketHandler = portHandlers.get(CHAT_SOCKET_OPEN_CHANNEL);
            if (socketHandler === undefined) throw new Error("missing socketHandler");
            const fakePort = makeFakePort();
            socketHandler(
              {
                ...authorizedEvent,
                ports: [fakePort.port],
              },
              { environmentId: ENV_ID, pathAndQuery: "/ws/voice" },
            );
            yield* Effect.promise(() => fakePort.openedPromise);
            assert.deepStrictEqual(ticketCalls, ["media"]);
            assert.strictEqual(relay.activeSocketCount(ENV_ID), 1);

            const pcm = new Uint8Array([1, 2, 3, 4]);
            fakePort.sendFromRenderer({ type: "text", data: '{"type":"start"}' });
            fakePort.sendFromRenderer({ type: "binary", data: pcm.buffer });
            assert.strictEqual(wsSent[0], '{"type":"start"}');
            assert.instanceOf(wsSent[1], Uint8Array);
            assert.deepStrictEqual([...(wsSent[1] as Uint8Array)], [1, 2, 3, 4]);

            // Trigger 0252 invalidation -> active MessagePort and upstream WS tear down immediately.
            for (const listener of invalidationListeners) {
              listener({ environmentId: ENV_ID, reason: "refused" });
            }
            yield* Effect.promise(() => fakePort.closedPromise);
            assert.isTrue(fakePort.isClosed());
            assert.strictEqual(relay.activeSocketCount(ENV_ID), 0);

            // A sign-out or an account switch: the new Chat view may come before the old one
            // goes. The old view's report ends with it, its late report changes nothing, and an
            // open request reaches only the view registered now.
            const newSent: Array<unknown> = [];
            relay.registerChatView({
              id: 56,
              isDestroyed: () => false,
              send: (_channel, payload) => newSent.push(payload),
            });
            assert.strictEqual(relay.activeEnvironment(), ENV_ID);
            relay.unregisterChatView(55);
            assert.isNull(relay.activeEnvironment());
            const sentBeforeSwitch = sentToView.length;
            activeHandler(authorizedEvent, { environmentId: ENV_ID });
            assert.isNull(relay.activeEnvironment());
            relay.openEnvironment(ENV_ID);
            assert.strictEqual(sentToView.length, sentBeforeSwitch);
            // The new view gets the request once it has its list (its first report).
            assert.deepStrictEqual(newSent, []);
            const newMain = makeMainFrame("lazurio-app://shell/index.html");
            activeHandler(
              {
                sender: { id: 56, isDestroyed: () => false, mainFrame: newMain },
                senderFrame: newMain,
              },
              { environmentId: null },
            );
            assert.deepStrictEqual(newSent, [ENV_ID]);
            activeHandler(
              {
                sender: { id: 56, isDestroyed: () => false, mainFrame: newMain },
                senderFrame: newMain,
              },
              { environmentId: ENV_ID },
            );
            assert.strictEqual(relay.activeEnvironment(), ENV_ID);
            // The catalog empties and lists the same id again: the earlier report does not
            // come back; only a new report from Chat sets it.
            listsNone = true;
            relay.notifyEnvironmentsChanged();
            assert.isNull(relay.activeEnvironment());
            listsNone = false;
            relay.notifyEnvironmentsChanged();
            assert.isNull(relay.activeEnvironment());
            activeHandler(
              {
                sender: { id: 56, isDestroyed: () => false, mainFrame: newMain },
                senderFrame: newMain,
              },
              { environmentId: ENV_ID },
            );
            assert.strictEqual(relay.activeEnvironment(), ENV_ID);
            // A sign-out ends the report at once, before any view goes.
            for (const listener of invalidationListeners) {
              listener({ environmentId: ENV_ID, reason: "signed-out" });
            }
            assert.isNull(relay.activeEnvironment());
            relay.unregisterChatView(56);
            assert.isNull(relay.activeEnvironment());
          }),
        );
      }),
  );

  it.effect(
    "surfaces unsupported-gateway on both HTTP proxy (502) and WebSocket relay (4426) with zero fallback",
    () =>
      Effect.gen(function* () {
        const catalog = makeCatalog(
          [
            {
              id: ENV_ID,
              kind: "work",
              baseHost: "env-01.example.lazurio.io",
              apps: ["launchpad", "t3code"],
              state: "active",
            },
          ],
          () => ({ name: "Alpha Workspace", organization: "Alpha" }),
        );
        const { ipc, portHandlers } = makeFakeRelayIpc();

        yield* Effect.scoped(
          Effect.gen(function* () {
            const relay = yield* serveNativeChatRelay({
              catalog,
              session: {
                connect: () =>
                  Effect.fail(
                    new NativeChatSessionError({
                      reason: "refused",
                      detail: "unsupported-gateway",
                    }),
                  ),
                getActiveGrant: () => Effect.succeedNone,
                reportUpstreamRefusal: () => Effect.void,
                onCredentialsInvalidated: () => () => {},
              },
              transport: {
                requestAuthenticatedHttp: () =>
                  Effect.die(new Error("must not call HTTP upstream")),
                issueWebSocketTicketFor: () => Effect.die(new Error("must not issue ticket")),
                connectWebSocketPath: () => Effect.die(new Error("must not connect WS")),
              },
              openExternal: async () => false,
              ipc,
            });

            relay.registerChatView({
              id: 7,
              isDestroyed: () => false,
              send: () => {},
            });

            const res = yield* Effect.promise(() =>
              relay.handleEnvironmentHttpRequest(
                new Request(`${ENV_ORIGIN}/.well-known/t3/environment`),
              ),
            );
            assert.strictEqual(res.status, 502);
            const payload = yield* Effect.promise(() => res.text());
            assert.include(payload, "unsupported-gateway");

            const socketHandler = portHandlers.get(CHAT_SOCKET_OPEN_CHANNEL);
            if (socketHandler === undefined) throw new Error("missing socketHandler");
            const fakePort = makeFakePort();
            socketHandler(
              {
                sender: { id: 7 },
                senderFrame: makeMainFrame("lazurio-app://shell/index.html"),
                ports: [fakePort.port],
              },
              { environmentId: ENV_ID, pathAndQuery: "/ws" },
            );
            yield* Effect.promise(() => fakePort.closedPromise);
            assert.isTrue(
              fakePort.fromMain.some(
                (msg) =>
                  typeof msg === "object" &&
                  msg !== null &&
                  (msg as { type?: unknown; code?: unknown; reason?: unknown }).type === "close" &&
                  (msg as { code?: unknown }).code === 4426 &&
                  (msg as { reason?: unknown }).reason === "unsupported-gateway",
              ),
            );
          }),
        );
      }),
  );

  it.effect(
    "surfaces localized clock-skew message only for gateway_proof_clock, while gateway_proof_invalid re-pairs once and falls back to generic connection error",
    () =>
      Effect.gen(function* () {
        assert.strictEqual(
          messages.cs.nativeChat.clockSkew,
          "Chat se nepřipojil, protože hodiny tohoto počítače jdou o víc než minutu jinak. Zapněte v nastavení systému automatické nastavení data a času a zkuste to znovu.",
        );
        assert.strictEqual(messages.cs.nativeChat.retry, "Zkusit znovu");
        assert.strictEqual(
          messages.en.nativeChat.clockSkew,
          "Chat couldn't connect because this computer's clock is off by more than a minute. Turn on automatic date and time in your system settings, then try again.",
        );
        assert.strictEqual(messages.en.nativeChat.retry, "Try again");

        const catalog = makeCatalog(
          [
            {
              id: ENV_ID,
              kind: "work",
              baseHost: "env-01.example.lazurio.io",
              apps: ["launchpad", "t3code"],
              state: "active",
            },
          ],
          () => ({ name: "Alpha Workspace", organization: "Alpha" }),
        );
        const { ipc, portHandlers } = makeFakeRelayIpc();

        // 1. gateway_proof_clock -> HTTP 401 clock-skew + localized CZ copy + retryLabel, WS 4401 clock-skew.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const relay = yield* serveNativeChatRelay({
              catalog,
              clockSkewMessage: messages.cs.nativeChat.clockSkew,
              retryLabel: messages.cs.nativeChat.retry,
              session: {
                connect: () =>
                  Effect.fail(
                    new NativeChatSessionError({
                      reason: "refused",
                      status: 401,
                      detail: "clock-skew",
                    }),
                  ),
                getActiveGrant: () => Effect.succeedNone,
                reportUpstreamRefusal: () => Effect.void,
                onCredentialsInvalidated: () => () => {},
              },
              transport: {
                requestAuthenticatedHttp: () =>
                  Effect.die(new Error("must not call HTTP upstream")),
                issueWebSocketTicketFor: () => Effect.die(new Error("must not issue ticket")),
                connectWebSocketPath: () => Effect.die(new Error("must not connect WS")),
              },
              openExternal: async () => false,
              ipc,
            });

            relay.registerChatView({
              id: 8,
              isDestroyed: () => false,
              send: () => {},
            });

            const res = yield* Effect.promise(() =>
              relay.handleEnvironmentHttpRequest(
                new Request(`${ENV_ORIGIN}/.well-known/t3/environment`),
              ),
            );
            assert.strictEqual(res.status, 401);
            const body = JSON.parse(yield* Effect.promise(() => res.text())) as Record<
              string,
              unknown
            >;
            assert.strictEqual(body["error"], "clock-skew");
            assert.strictEqual(body["message"], messages.cs.nativeChat.clockSkew);
            assert.strictEqual(body["retryLabel"], messages.cs.nativeChat.retry);

            const socketHandler = portHandlers.get(CHAT_SOCKET_OPEN_CHANNEL);
            if (socketHandler === undefined) throw new Error("missing socketHandler");
            const fakePort = makeFakePort();
            socketHandler(
              {
                sender: { id: 8 },
                senderFrame: makeMainFrame("lazurio-app://shell/index.html"),
                ports: [fakePort.port],
              },
              { environmentId: ENV_ID, pathAndQuery: "/ws" },
            );
            yield* Effect.promise(() => fakePort.closedPromise);
            assert.isTrue(
              fakePort.fromMain.some(
                (msg) =>
                  typeof msg === "object" &&
                  msg !== null &&
                  (msg as { type?: unknown }).type === "error" &&
                  (msg as { message?: unknown }).message === messages.cs.nativeChat.clockSkew,
              ),
            );
            assert.isTrue(
              fakePort.fromMain.some(
                (msg) =>
                  typeof msg === "object" &&
                  msg !== null &&
                  (msg as { type?: unknown }).type === "close" &&
                  (msg as { code?: unknown }).code === 4401 &&
                  (msg as { reason?: unknown }).reason === "clock-skew",
              ),
            );
          }),
        );

        // 2. gateway_proof_invalid: re-pairs once and succeeds if gateway recovers; if repeated,
        //    returns a generic connection error and NEVER the clock-skew sentence.
        const dpopKeyPair = yield* generateDpopKeyPair();
        const { ipc: ipc2, portHandlers: portHandlers2 } = makeFakeRelayIpc();
        let currentGrant: Option.Option<ActiveChatGrant> = Option.some({
          target: {
            environmentId: ENV_ID,
            chatOrigin: "https://t3code.env-01.example.lazurio.io",
          },
          accessToken: Redacted.make("gen-1-token"),
          dpopKeyPair,
          generation: 1,
        });
        let connectCalls = 0;
        let httpAttempts = 0;
        let repeatInvalid = false;
        const reportedRefusals: Array<{ status: 401 | 403 | 409; errorCode: string | undefined }> =
          [];

        yield* Effect.scoped(
          Effect.gen(function* () {
            const relay = yield* serveNativeChatRelay({
              catalog,
              clockSkewMessage: messages.cs.nativeChat.clockSkew,
              retryLabel: messages.cs.nativeChat.retry,
              session: {
                connect: (target) =>
                  Effect.sync(() => {
                    connectCalls += 1;
                    currentGrant = Option.some({
                      target,
                      accessToken: Redacted.make(`gen-${connectCalls + 1}-token`),
                      dpopKeyPair,
                      generation: connectCalls + 1,
                    });
                    return {
                      environmentId: target.environmentId,
                      chatOrigin: target.chatOrigin,
                      state: {
                        phase: "connected" as const,
                        generation: connectCalls + 1,
                        availableThreads: [],
                      },
                      credentialGeneration: connectCalls + 1,
                    };
                  }),
                getActiveGrant: () => Effect.sync(() => currentGrant),
                reportUpstreamRefusal: (_envId, _gen, status, errorCode) =>
                  Effect.sync(() => {
                    reportedRefusals.push({ status, errorCode });
                    currentGrant = Option.none();
                  }),
                onCredentialsInvalidated: () => () => {},
              },
              transport: {
                requestAuthenticatedHttp: () =>
                  Effect.sync(() => {
                    httpAttempts += 1;
                    if (repeatInvalid || httpAttempts === 1) {
                      return {
                        status: 401,
                        contentType: "application/json",
                        headers: { "content-type": "application/json" },
                        body: new TextEncoder().encode('{"error":"gateway_proof_invalid"}'),
                        gatewayErrorCode: "gateway_proof_invalid",
                      };
                    }
                    return {
                      status: 200,
                      contentType: "application/json",
                      headers: { "content-type": "application/json" },
                      body: new TextEncoder().encode('{"ok":true}'),
                    };
                  }),
                issueWebSocketTicketFor: (target) =>
                  Effect.fail(
                    new NativeChatTransportError({
                      reason: "http-status",
                      status: 401,
                      url: target.chatOrigin,
                      errorCode: "gateway_proof_invalid",
                    }),
                  ),
                connectWebSocketPath: () => Effect.die(new Error("must not open WS")),
              },
              openExternal: async () => false,
              ipc: ipc2,
            });

            relay.registerChatView({
              id: 9,
              isDestroyed: () => false,
              send: () => {},
            });

            // 2a. Transient gateway_proof_invalid on HTTP -> wipes, re-pairs once, succeeds (200).
            const recoveredRes = yield* Effect.promise(() =>
              relay.handleEnvironmentHttpRequest(
                new Request(`${ENV_ORIGIN}/.well-known/t3/environment`),
              ),
            );
            assert.strictEqual(recoveredRes.status, 200);
            assert.strictEqual(connectCalls, 1);
            assert.strictEqual(httpAttempts, 2);
            assert.deepStrictEqual(reportedRefusals, [
              { status: 401, errorCode: "gateway_proof_invalid" },
            ]);

            // 2b. Repeated gateway_proof_invalid on HTTP -> generic 502 connection-failed, never clock-skew.
            repeatInvalid = true;
            const repeatedRes = yield* Effect.promise(() =>
              relay.handleEnvironmentHttpRequest(
                new Request(`${ENV_ORIGIN}/.well-known/t3/environment`),
              ),
            );
            assert.strictEqual(repeatedRes.status, 502);
            const repeatedText = yield* Effect.promise(() => repeatedRes.text());
            assert.include(repeatedText, "connection-failed");
            assert.notInclude(repeatedText, "clock-skew");
            assert.notInclude(repeatedText, messages.cs.nativeChat.clockSkew);

            // 2c. Repeated gateway_proof_invalid on WS ticket -> generic error, never clock-skew.
            const socketHandler2 = portHandlers2.get(CHAT_SOCKET_OPEN_CHANNEL);
            if (socketHandler2 === undefined) throw new Error("missing socketHandler2");
            const invalidPort = makeFakePort();
            socketHandler2(
              {
                sender: { id: 9 },
                senderFrame: makeMainFrame("lazurio-app://shell/index.html"),
                ports: [invalidPort.port],
              },
              { environmentId: ENV_ID, pathAndQuery: "/ws" },
            );
            yield* Effect.promise(() => invalidPort.closedPromise);
            assert.isFalse(
              invalidPort.fromMain.some(
                (msg) =>
                  typeof msg === "object" &&
                  msg !== null &&
                  ((msg as { message?: unknown }).message === messages.cs.nativeChat.clockSkew ||
                    (msg as { reason?: unknown }).reason === "clock-skew"),
              ),
            );
            assert.isTrue(
              invalidPort.fromMain.some(
                (msg) =>
                  typeof msg === "object" &&
                  msg !== null &&
                  (msg as { type?: unknown }).type === "close" &&
                  (msg as { code?: unknown }).code === 4401 &&
                  (msg as { reason?: unknown }).reason === "ticket-failed",
              ),
            );
          }),
        );
      }),
  );

  it.effect(
    "preserves opening port through real NativeChatSession refusal invalidation while closing stale sockets and honoring disconnect",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lazurio-relay-int-"))),
        (storageDir) =>
          Effect.gen(function* () {
            const nowMs = 1_760_000_000_000;
            const authRef = yield* SubscriptionRef.make<AuthState>("signedIn");
            const catalog = makeCatalog(
              [
                {
                  id: ENV_ID,
                  kind: "work",
                  baseHost: "env-01.example.lazurio.io",
                  apps: ["launchpad", "t3code"],
                  state: "active",
                },
              ],
              () => ({ name: "Alpha Workspace", organization: "Alpha" }),
            );

            let pairCount = 0;
            let pairErrorCode: string | undefined;
            let relayTicketMode: "ok" | "clock" | "invalid-once" | "gate" = "ok";
            let ticketGate: Deferred.Deferred<void> | undefined;
            let ticketEntered: Deferred.Deferred<void> | undefined;

            const makeSocket = (): Effect.Effect<NativeChatWebSocket> =>
              Effect.gen(function* () {
                const inbox = yield* Queue.unbounded<NativeChatWebSocketPayload>();
                const closedDef = yield* Deferred.make<NativeChatWebSocketClose>();
                let done = false;
                return {
                  redactedUrl: "wss://t3code.env-01.example.lazurio.io/ws",
                  send: () => Effect.void,
                  messages: Stream.empty,
                  frames: Stream.fromQueue(inbox),
                  close: (code = 1000, reason = "") =>
                    Effect.sync(() => {
                      if (done) return;
                      done = true;
                      Deferred.doneUnsafe(closedDef, Effect.succeed({ code, reason }));
                    }),
                  awaitClose: Deferred.await(closedDef),
                };
              });

            const transport: NativeChatTransportShape = {
              pair: (target) =>
                Effect.gen(function* () {
                  pairCount += 1;
                  if (pairErrorCode !== undefined) {
                    return yield* new NativeChatTransportError({
                      reason: "http-status",
                      status: 401,
                      url: target.chatOrigin,
                      errorCode: pairErrorCode,
                    });
                  }
                  return {
                    environmentId: target.environmentId,
                    chatOrigin: target.chatOrigin,
                    credential: Redacted.make(`boot-${pairCount}`),
                    expiresAtMs: nowMs + 60_000,
                    leaseExpiresAtMs: nowMs + 240_000,
                    sessionExpiresAtMs: nowMs + 3_600_000,
                  };
                }),
              exchangeBootstrap: () =>
                Effect.succeed({
                  accessToken: Redacted.make(`access-${pairCount}`),
                  accessTokenExpiresAtMs: nowMs + 300_000,
                  scope: "orchestration:read orchestration:operate",
                }),
              revokeClientSession: () => Effect.succeed(true),
              issueWebSocketTicket: () =>
                Effect.succeed({
                  ticket: Redacted.make(`session-ticket-${pairCount}`),
                  expiresAtMs: nowMs + 30_000,
                }),
              issueWebSocketTicketFor: (target) =>
                Effect.gen(function* () {
                  if (relayTicketMode === "clock") {
                    return yield* new NativeChatTransportError({
                      reason: "http-status",
                      status: 401,
                      url: target.chatOrigin,
                      errorCode: "gateway_proof_clock",
                    });
                  }
                  if (relayTicketMode === "invalid-once") {
                    relayTicketMode = "ok";
                    return yield* new NativeChatTransportError({
                      reason: "http-status",
                      status: 401,
                      url: target.chatOrigin,
                      errorCode: "gateway_proof_invalid",
                    });
                  }
                  if (relayTicketMode === "gate" && ticketGate !== undefined) {
                    if (ticketEntered !== undefined) {
                      yield* Deferred.succeed(ticketEntered, undefined);
                    }
                    yield* Deferred.await(ticketGate);
                  }
                  return {
                    ticket: Redacted.make(`relay-ticket-${pairCount}`),
                    expiresAtMs: nowMs + 30_000,
                  };
                }),
              listThreads: () => Effect.succeed({ threads: [] }),
              requestAuthenticatedHttp: (target) =>
                Effect.fail(
                  new NativeChatTransportError({
                    reason: "http-status",
                    status: 501,
                    url: target.chatOrigin,
                  }),
                ),
              connectWebSocket: () => makeSocket(),
              connectWebSocketPath: () => makeSocket(),
            };

            const memoryKeystore: Keystore = {
              available: () => true,
              backend: () => undefined,
              seal: (text) => Buffer.from(`sealed:${text}`, "utf8"),
              open: (sealed) => {
                const raw = Buffer.from(sealed).toString("utf8");
                if (!raw.startsWith("sealed:")) throw new Error("corrupt sealed payload");
                return raw.slice("sealed:".length);
              },
            };

            const session = yield* makeNativeChatSession({
              auth: {
                state: SubscriptionRef.get(authRef),
                changes: SubscriptionRef.changes(authRef),
                sessionId: Effect.succeedSome("auth-session-1"),
                nativeChatPairingToken: Effect.succeed(Redacted.make("pairing-token-1")),
              },
              transport,
              keystore: memoryKeystore,
              storageDir,
              allowWithoutKeystore: false,
              nowMs: Effect.succeed(nowMs),
            });

            const { ipc, portHandlers } = makeFakeRelayIpc();
            const relay = yield* serveNativeChatRelay({
              catalog,
              session,
              transport,
              clockSkewMessage: messages.cs.nativeChat.clockSkew,
              retryLabel: messages.cs.nativeChat.retry,
              openExternal: async () => false,
              ipc,
            });
            relay.registerChatView({ id: 21, isDestroyed: () => false, send: () => {} });
            const socketHandler = portHandlers.get(CHAT_SOCKET_OPEN_CHANNEL);
            if (socketHandler === undefined) throw new Error("missing socketHandler");

            const openPort = () => {
              const fake = makeFakePort();
              socketHandler(
                {
                  sender: { id: 21 },
                  senderFrame: makeMainFrame("lazurio-app://shell/index.html"),
                  ports: [fake.port],
                },
                { environmentId: ENV_ID, pathAndQuery: "/ws" },
              );
              return fake;
            };

            // 1. Pair fails with 401 gateway_proof_clock -> real session wipes & emits refused,
            //    yet opening port still delivers the localized clock message and 4401 clock-skew.
            pairErrorCode = "gateway_proof_clock";
            const clockOnPair = openPort();
            yield* Effect.promise(() => clockOnPair.closedPromise);
            assert.isTrue(
              clockOnPair.fromMain.some(
                (msg) =>
                  typeof msg === "object" &&
                  msg !== null &&
                  (msg as { type?: unknown }).type === "error" &&
                  (msg as { message?: unknown }).message === messages.cs.nativeChat.clockSkew,
              ),
            );
            assert.isTrue(
              clockOnPair.fromMain.some(
                (msg) =>
                  typeof msg === "object" &&
                  msg !== null &&
                  (msg as { type?: unknown }).type === "close" &&
                  (msg as { code?: unknown }).code === 4401 &&
                  (msg as { reason?: unknown }).reason === "clock-skew",
              ),
            );

            // 2. Establish S1, then open P2 with transient 401 gateway_proof_invalid ->
            //    stale S1 closes immediately, while P2 survives wipe, re-pairs, and opens cleanly.
            pairErrorCode = undefined;
            const s1 = openPort();
            yield* Effect.promise(() => s1.openedPromise);
            const pairBeforeInvalid = pairCount;
            relayTicketMode = "invalid-once";
            const p2 = openPort();
            yield* Effect.promise(() => s1.closedPromise);
            yield* Effect.promise(() => p2.openedPromise);
            assert.isTrue(s1.isClosed());
            assert.strictEqual(pairCount, pairBeforeInvalid + 1);
            assert.strictEqual(relay.activeSocketCount(ENV_ID), 1);

            // 3. With P2 established, open P3 hitting 401 gateway_proof_clock ->
            //    established P2 closes immediately (refused), P3 delivers localized clock message.
            relayTicketMode = "clock";
            const p3 = openPort();
            yield* Effect.promise(() => p2.closedPromise);
            yield* Effect.promise(() => p3.closedPromise);
            assert.isTrue(p2.isClosed());
            assert.isTrue(
              p3.fromMain.some(
                (msg) =>
                  typeof msg === "object" &&
                  msg !== null &&
                  (msg as { type?: unknown }).type === "error" &&
                  (msg as { message?: unknown }).message === messages.cs.nativeChat.clockSkew,
              ),
            );
            assert.isTrue(
              p3.fromMain.some(
                (msg) =>
                  typeof msg === "object" &&
                  msg !== null &&
                  (msg as { type?: unknown }).type === "close" &&
                  (msg as { code?: unknown }).code === 4401 &&
                  (msg as { reason?: unknown }).reason === "clock-skew",
              ),
            );

            // 4. Disconnect while a port is still opening closes that opening port immediately.
            relayTicketMode = "ok";
            const p4 = openPort();
            yield* Effect.promise(() => p4.openedPromise);
            ticketGate = yield* Deferred.make<void>();
            ticketEntered = yield* Deferred.make<void>();
            relayTicketMode = "gate";
            const p5 = openPort();
            yield* Deferred.await(ticketEntered);
            yield* session.disconnect(ENV_ID);
            yield* Effect.promise(() => p5.closedPromise);
            yield* Effect.promise(() => p4.closedPromise);
            yield* Deferred.succeed(ticketGate, undefined);
            assert.isTrue(p5.isClosed());
            assert.strictEqual(relay.activeSocketCount(ENV_ID), 0);
          }),
        (storageDir) =>
          Effect.sync(() => NodeFS.rmSync(storageDir, { recursive: true, force: true })),
      ).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeFileSystem.layer, EffectNodePath.layer)),
      ),
  );
});

// The switcher's choice reaches Chat only once Chat has its list, and the top bar learns whether
// Chat opened it (Lazurio/lazurio-app-v2#63): Chat ignores an open request before its list arrives
// and always reports once when it does.
describe("NativeChatRelay keeps the switcher's choice until Chat opens it", () => {
  const ENV_B = "00000000-0000-4000-8000-0000000e0002";
  const TIMEOUT = 20_000;
  const FAILED_SHOWN = 8_000;

  // Timers that run only when the test moves the clock.
  const makeTimers = () => {
    let now = 0;
    let nextId = 1;
    const timers = new Map<number, { readonly at: number; readonly run: () => void }>();
    return {
      setTimer: (run: () => void, ms: number) => {
        const id = nextId;
        nextId += 1;
        timers.set(id, { at: now + ms, run });
        return id;
      },
      clearTimer: (timer: unknown) => {
        timers.delete(timer as number);
      },
      advance: (ms: number) => {
        const until = now + ms;
        for (;;) {
          const due = [...timers.entries()]
            .filter(([, timer]) => timer.at <= until)
            .toSorted((a, b) => a[1].at - b[1].at)[0];
          if (due === undefined) break;
          timers.delete(due[0]);
          now = due[1].at;
          due[1].run();
        }
        now = until;
      },
      pending: () => timers.size,
    };
  };

  const withRelay = (
    test: (setup: {
      readonly relay: Effect.Success<ReturnType<typeof serveNativeChatRelay>>;
      readonly timers: ReturnType<typeof makeTimers>;
      readonly addView: (id: number) => Array<unknown>;
      readonly report: (viewId: number, environmentId: string | null) => void;
      readonly signOut: () => void;
      readonly unlist: (environmentId: string) => void;
      readonly states: Array<string>;
    }) => void,
  ) =>
    Effect.gen(function* () {
      const catalog = makeCatalog(
        [ENV_ID, ENV_B].map((id, index) => ({
          id,
          kind: "work",
          baseHost: `env-0${index + 1}.example.lazurio.io`,
          apps: ["launchpad", "t3code"],
          state: "active",
        })),
        () => ({ name: "Pracovní stanice" }),
      );
      const unlisted = new Set<string>();
      const invalidationListeners = new Set<(event: CredentialInvalidationEvent) => void>();
      const { ipc, messageHandlers } = makeFakeRelayIpc();
      const timers = makeTimers();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const relay = yield* serveNativeChatRelay({
            catalog: {
              ...catalog,
              listAvailable: () =>
                catalog.listAvailable().filter((entry) => !unlisted.has(entry.environmentId)),
            },
            session: {
              connect: () => Effect.die(new Error("not needed")),
              getActiveGrant: () => Effect.succeedNone,
              reportUpstreamRefusal: () => Effect.void,
              onCredentialsInvalidated: (listener) => {
                invalidationListeners.add(listener);
                return () => {
                  invalidationListeners.delete(listener);
                };
              },
            },
            transport: {
              requestAuthenticatedHttp: () => Effect.die(new Error("not needed")),
              issueWebSocketTicketFor: () => Effect.die(new Error("not needed")),
              connectWebSocketPath: () => Effect.die(new Error("not needed")),
            },
            openExternal: async () => false,
            ipc,
            openTimeoutMs: TIMEOUT,
            failedShownMs: FAILED_SHOWN,
            setTimer: timers.setTimer,
            clearTimer: timers.clearTimer,
          });
          const activeHandler = messageHandlers.get(CHAT_ACTIVE_ENVIRONMENT_CHANNEL);
          if (activeHandler === undefined) throw new Error("missing activeHandler");
          // Every state the top bar would learn, in order.
          const states: Array<string> = [];
          relay.onOpenStateChange(() => {
            const state = relay.openState();
            states.push(state === null ? "none" : `${state.phase} ${state.environmentId}`);
          });
          test({
            relay,
            timers,
            addView: (id) => {
              const opened: Array<unknown> = [];
              relay.registerChatView({
                id,
                isDestroyed: () => false,
                send: (channel, payload) => {
                  if (channel === CHAT_OPEN_ENVIRONMENT_CHANNEL) opened.push(payload);
                },
              });
              return opened;
            },
            report: (viewId, environmentId) => {
              const frame = makeMainFrame("lazurio-app://shell/index.html");
              activeHandler(
                {
                  sender: { id: viewId, isDestroyed: () => false, mainFrame: frame },
                  senderFrame: frame,
                },
                { environmentId },
              );
            },
            signOut: () => {
              for (const listener of invalidationListeners) {
                listener({ environmentId: ENV_ID, reason: "signed-out" });
              }
            },
            unlist: (environmentId) => {
              unlisted.add(environmentId);
              relay.notifyEnvironmentsChanged();
            },
            states,
          });
        }),
      );
      // The relay's scope closed: no timer of it is left.
      assert.strictEqual(timers.pending(), 0);
    });

  it.effect("waits for a Chat view's first report before it sends a choice made at startup", () =>
    withRelay(({ relay, addView, report, states }) => {
      relay.openEnvironment("not-listed");
      assert.isNull(relay.openState());
      // The choice comes before any Chat view: nobody to send it to, but it is kept.
      relay.openEnvironment(ENV_B);
      assert.deepStrictEqual(relay.openState(), { phase: "opening", environmentId: ENV_B });
      // Chat's view registers, its list not there yet: Chat would ignore the request.
      const first = addView(31);
      const other = addView(32);
      assert.deepStrictEqual(first, []);
      // Its list arrives and Chat reports once (no thread open yet): now the request goes, once,
      // only to that view.
      report(31, null);
      assert.deepStrictEqual(first, [ENV_B]);
      assert.deepStrictEqual(other, []);
      report(31, null);
      report(31, ENV_ID);
      assert.deepStrictEqual(first, [ENV_B]);
      assert.deepStrictEqual(relay.openState(), { phase: "opening", environmentId: ENV_B });
      // Chat opened a thread there: done.
      report(31, ENV_B);
      assert.isNull(relay.openState());
      assert.deepStrictEqual(states, [`opening ${ENV_B}`, "none"]);
    }),
  );

  it.effect("sends a choice at once to a ready view and ends when Chat reports it", () =>
    withRelay(({ relay, addView, report, timers, states }) => {
      const opened = addView(41);
      report(41, null);
      relay.openEnvironment(ENV_ID);
      assert.deepStrictEqual(opened, [ENV_ID]);
      report(41, ENV_ID);
      assert.isNull(relay.openState());
      timers.advance(TIMEOUT * 2);
      assert.deepStrictEqual(states, [`opening ${ENV_ID}`, "none"]);
      // A view whose first report is the chosen id already works there: it keeps its thread.
      relay.openEnvironment(ENV_B);
      const late = addView(42);
      report(42, ENV_B);
      assert.deepStrictEqual(late, []);
      assert.isNull(relay.openState());
    }),
  );

  it.effect("says Chat did not open it after the timeout, then stops saying so", () =>
    withRelay(({ relay, addView, report, timers, states }) => {
      const opened = addView(51);
      report(51, null);
      relay.openEnvironment(ENV_B);
      timers.advance(TIMEOUT - 1);
      assert.deepStrictEqual(relay.openState(), { phase: "opening", environmentId: ENV_B });
      timers.advance(1);
      assert.deepStrictEqual(relay.openState(), { phase: "failed", environmentId: ENV_B });
      // A view ready now gets no request that has already ended.
      const late = addView(52);
      report(52, null);
      assert.deepStrictEqual(late, []);
      timers.advance(FAILED_SHOWN - 1);
      assert.deepStrictEqual(relay.openState(), { phase: "failed", environmentId: ENV_B });
      timers.advance(1);
      assert.isNull(relay.openState());
      assert.deepStrictEqual(states, [`opening ${ENV_B}`, `failed ${ENV_B}`, "none"]);
      assert.deepStrictEqual(opened, [ENV_B]);
      // Chose again after a failure: a new request, and Chat opening it late still clears the note.
      relay.openEnvironment(ENV_B);
      timers.advance(TIMEOUT);
      assert.strictEqual(relay.openState()?.phase, "failed");
      report(51, ENV_B);
      assert.isNull(relay.openState());
      assert.deepStrictEqual(opened, [ENV_B, ENV_B]);
    }),
  );

  it.effect("lets a new choice replace the pending one without a failure", () =>
    withRelay(({ relay, addView, report, timers, states }) => {
      const opened = addView(61);
      report(61, null);
      relay.openEnvironment(ENV_ID);
      timers.advance(TIMEOUT - 10);
      relay.openEnvironment(ENV_B);
      assert.deepStrictEqual(relay.openState(), { phase: "opening", environmentId: ENV_B });
      // The first choice's timeout is gone; the new one counts from the new choice.
      timers.advance(10);
      assert.deepStrictEqual(relay.openState(), { phase: "opening", environmentId: ENV_B });
      // Chat opening the earlier choice does not end the new one.
      report(61, ENV_ID);
      assert.deepStrictEqual(relay.openState(), { phase: "opening", environmentId: ENV_B });
      report(61, ENV_B);
      assert.isNull(relay.openState());
      assert.deepStrictEqual(opened, [ENV_ID, ENV_B]);
      assert.deepStrictEqual(states, [`opening ${ENV_ID}`, `opening ${ENV_B}`, "none"]);
    }),
  );

  it.effect("ends the choice on sign-out and when its Environment leaves the catalog", () =>
    withRelay(({ relay, addView, report, timers, signOut, unlist, states }) => {
      relay.openEnvironment(ENV_ID);
      signOut();
      assert.isNull(relay.openState());
      // No failure follows, and a view ready later gets nothing.
      timers.advance(TIMEOUT * 2);
      assert.isNull(relay.openState());
      const opened = addView(71);
      report(71, null);
      assert.deepStrictEqual(opened, []);
      // A failure on show clears with a sign-out too.
      relay.openEnvironment(ENV_ID);
      timers.advance(TIMEOUT);
      assert.strictEqual(relay.openState()?.phase, "failed");
      signOut();
      assert.isNull(relay.openState());
      // The chosen Environment leaves the catalog: Chat cannot open it.
      relay.openEnvironment(ENV_B);
      unlist(ENV_ID);
      assert.deepStrictEqual(relay.openState(), { phase: "opening", environmentId: ENV_B });
      unlist(ENV_B);
      assert.isNull(relay.openState());
      timers.advance(TIMEOUT * 2);
      assert.isNull(relay.openState());
      assert.deepStrictEqual(states, [
        `opening ${ENV_ID}`,
        "none",
        `opening ${ENV_ID}`,
        `failed ${ENV_ID}`,
        "none",
        `opening ${ENV_B}`,
        "none",
      ]);
      assert.deepStrictEqual(opened, [ENV_ID, ENV_B]);
    }),
  );

  it.effect("asks nothing of Chat when it already works in the Environment chosen", () =>
    withRelay(({ relay, addView, report, timers, states }) => {
      const opened = addView(81);
      report(81, ENV_ID);
      relay.openEnvironment(ENV_ID);
      // Chat keeps its thread there: a request could not be confirmed (its report would not
      // change), so none is sent and nothing waits.
      assert.deepStrictEqual(opened, []);
      assert.isNull(relay.openState());
      assert.strictEqual(timers.pending(), 0);
      assert.deepStrictEqual(states, []);
    }),
  );

  it.effect("lets a later choice of Chat's own Environment stop an earlier one Chat waits on", () =>
    withRelay(({ relay, addView, report, timers }) => {
      const opened = addView(91);
      report(91, ENV_ID);
      relay.openEnvironment(ENV_B);
      // Chat is in ENV_ID and waits on ENV_B; choosing ENV_ID again must reach Chat, which stops
      // that wait only on another request.
      relay.openEnvironment(ENV_ID);
      assert.deepStrictEqual(opened, [ENV_B, ENV_ID]);
      assert.isNull(relay.openState());
      assert.strictEqual(timers.pending(), 0);
      // With nothing waiting, choosing it again asks nothing.
      relay.openEnvironment(ENV_ID);
      assert.deepStrictEqual(opened, [ENV_B, ENV_ID]);
    }),
  );

  it.effect("ends a pending choice and its timer when the relay closes", () =>
    withRelay(({ relay, timers }) => {
      relay.openEnvironment(ENV_ID);
      assert.strictEqual(timers.pending(), 1);
    }),
  );
});
