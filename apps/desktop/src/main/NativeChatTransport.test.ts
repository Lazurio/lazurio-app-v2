// @effect-diagnostics-next-line nodeBuiltinImport:off - Verifies RFC 6455 accept keys and DPoP ES256 proofs in tests.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Static boundary assertions on source files.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Runs a real local HTTP CONNECT proxy in tests.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Runs a real local TLS + WebSocket upstream server in tests.
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Paths for static boundary checks.
import * as NodePath from "node:path";

import { create } from "@bufbuild/protobuf";
import { ProxyEndpointSchema, type ProxyEndpoint } from "@lazurio/app-contracts/tailnet/v1";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Inspectable from "effect/Inspectable";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { selfSigned } from "../../e2e/certificate.ts";
import type { ChatTextStore, ChatTextRequest, ChatTextResult } from "./NativeChatText.ts";
import { makeChatOpening } from "./NativeChatOpening.ts";
import { LOCAL_ENTRY } from "./LocalScheme.ts";
import type { ChatAccountSnapshot } from "./AuthClient.ts";
import {
  ACCESS_TOKEN_TYPE,
  BOOTSTRAP_TOKEN_TYPE,
  CLIENT_REVOKE_PATH,
  decodeWsRpcExitFrames,
  encodeOlderSettledThreadsRpcRequest,
  EnvironmentChatTargetSchema,
  exchangeNativeChatV1,
  selectNativeChatBindings,
  retireNativeChatExchange,
  runBoundChatOperation,
  type NativeChatTarget,
  generateDpopKeyPair,
  importDpopKeyPair,
  isGatewayClockSkewErrorCode,
  isGatewayProofInvalidErrorCode,
  makeTransport,
  MAX_CHAT_SESSION_TTL_MS,
  NativeChatTransport,
  NativeChatTransportError,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  pairNativeChatV1,
  PAIRING_PATH,
  parseGatewayErrorCode,
  parseOlderSettledThreadsCount,
  parseOlderSettledThreadsPage,
  PersistedDpopJwkSchema,
  redactUrl,
  SHELL_SNAPSHOT_PATH,
  SUPPORTED_GATEWAY_VERSION,
  TOKEN_EXCHANGE_GRANT_TYPE,
  WS_RPC_GET_OLDER_SETTLED_THREADS,
  WS_RPC_PAGE_LIMIT,
  TOKEN_EXCHANGE_PATH,
  validateEnvironmentTarget,
  WS_PATH,
  WS_TICKET_MEDIA_PATH,
  WS_TICKET_RPC_PATH,
  WS_VOICE_PATH,
  type ClientExchangeMetadata,
  type DpopAccessGrant,
  type DpopKeyPair,
  type EnvironmentChatTarget,
  type NativeChatWebSocket,
  type NativeChatWebSocketClose,
  type PairingCredential,
  type WebSocketTicket,
} from "./NativeChatTransport.ts";
import { proxyForHost, type TailnetConfig } from "./Tailnet.ts";

const isTransportError = Schema.is(NativeChatTransportError);
const decodeTarget = Schema.decodeUnknownOption(EnvironmentChatTargetSchema);
const decodePersistedJwk = Schema.decodeUnknownOption(PersistedDpopJwkSchema);
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// Unresolvable hostname: OS DNS cannot resolve this; only the helper CONNECT proxy routes it.
const CHAT_HOST = "t3code.env-01.example.lazurio.io";
const TARGET: EnvironmentChatTarget = {
  environmentId: "env-01",
  chatOrigin: `https://${CHAT_HOST}`,
};

const TAILNETS: ReadonlyArray<TailnetConfig> = [
  {
    tailnet: "example-org",
    controlUrl: "https://headscale.example.lazurio.io",
    hostname: "lazurio-app-test",
    domains: ["example.lazurio.io"],
  },
];

const FIXED_NOW_MS = 1_760_000_000_000;
const isoUtc = (epochMs: number): string => DateTime.formatIso(DateTime.makeUnsafe(epochMs));

const readBodyBytes = (request: NodeHttp.IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });

// Minimal RFC 6455 unmasked server frame encoder for the local TLS WebSocket test server.
const encodeServerFrame = (
  opcode: number,
  payload: Uint8Array,
  options: { readonly fin?: boolean; readonly masked?: boolean } = {},
): Buffer => {
  const finBit = options.fin === false ? 0x00 : 0x80;
  const maskBit = options.masked === true ? 0x80 : 0x00;
  const length = payload.length;
  let headerLength = 2;
  if (length >= 126 && length <= 0xffff) headerLength += 2;
  else if (length > 0xffff) headerLength += 8;
  const maskLen = options.masked === true ? 4 : 0;
  const frame = Buffer.alloc(headerLength + maskLen + length);
  frame[0] = finBit | (opcode & 0x0f);
  if (length < 126) {
    frame[1] = maskBit | length;
  } else if (length <= 0xffff) {
    frame[1] = maskBit | 126;
    frame.writeUInt16BE(length, 2);
  } else {
    frame[1] = maskBit | 127;
    frame.writeBigUInt64BE(BigInt(length), 2);
  }
  frame.set(payload, headerLength + maskLen);
  return frame;
};

interface RecordedRequest {
  readonly method: string;
  readonly host: string | undefined;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly contentType: string | undefined;
  readonly duration: NodeHttp.IncomingHttpHeaders[string];
  readonly dpop: string | undefined;
  readonly nativeLease: string | undefined;
  readonly gatewayDpop: string | undefined;
  readonly orchestrationProtocol: string | undefined;
  readonly cookie: string | undefined;
  readonly origin: string | undefined;
  readonly body: string;
}

interface RecordedCloseFrame {
  readonly payloadLength: number;
  readonly code: number | undefined;
  readonly reason: string;
}

interface UpstreamHarness {
  readonly port: number;
  readonly ca: string;
  readonly requests: Array<RecordedRequest>;
  readonly wsUpgradeUrls: Array<string>;
  readonly wsReceivedMessages: Array<string>;
  readonly wsReceivedBinary: Array<Uint8Array>;
  readonly wsClientCloseFrames: Queue.Queue<RecordedCloseFrame>;
  readonly settings: {
    exchangeReply?: (path: string, response: NodeHttp.ServerResponse) => void;
    pairingReply?: (proof: string, response: NodeHttp.ServerResponse) => void;
    redirectPath: string | undefined;
    statusByPath: Record<string, number>;
    errorCodeByPath: Record<string, string>;
    wsUpgradeErrorCode: string | undefined;
    overridePairingSessionTtlMs: number | undefined;
    overridePairingGateway: unknown;
    useOverridePairingGateway: boolean;
    overrideTokenType: "DPoP" | "Bearer";
    overrideShellBody: string | undefined;
    overrideCompactShellBody: string | undefined;
    expectedOrchestrationProtocol: string;
    wsTicketValue: string;
    wsMode:
      | "echo"
      | "fragmented"
      | "masked-frame"
      | "oversized-fragment"
      | "orphan-continuation"
      | "empty-close"
      | "peer-close-4403";
  };
}

// Local TLS HTTPS + RFC 6455 WebSocket server presenting a certificate for the given SAN names.
const startUpstreamTlsServer = (sanNames: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const wsClientCloseFrames = yield* Queue.unbounded<RecordedCloseFrame>();
    return yield* Effect.acquireRelease(
      Effect.callback<{ readonly server: NodeHttps.Server; readonly harness: UpstreamHarness }>(
        (resume) => {
          const certificate = selfSigned(sanNames);
          const requests: Array<RecordedRequest> = [];
          const wsUpgradeUrls: Array<string> = [];
          const wsReceivedMessages: Array<string> = [];
          const wsReceivedBinary: Array<Uint8Array> = [];
          const sockets = new Set<NodeNet.Socket>();
          const settings: UpstreamHarness["settings"] = {
            redirectPath: undefined,
            statusByPath: {},
            errorCodeByPath: {},
            wsUpgradeErrorCode: undefined,
            overridePairingSessionTtlMs: undefined,
            overridePairingGateway: undefined,
            useOverridePairingGateway: false,
            overrideTokenType: "DPoP",
            overrideShellBody: undefined,
            overrideCompactShellBody: undefined,
            expectedOrchestrationProtocol: ORCHESTRATION_PROTOCOL_VERSION,
            wsTicketValue: "ws-ticket-secret-value-998877",
            wsMode: "echo",
          };

          const server = NodeHttps.createServer(
            { key: certificate.key, cert: certificate.cert },
            (request, response) => {
              void readBodyBytes(request).then((bodyBytes) => {
                const body = bodyBytes.toString("utf8");
                const rawUrl = request.url ?? "/";
                const pathOnly = rawUrl.split("?")[0] ?? rawUrl;
                requests.push({
                  method: request.method ?? "",
                  host: request.headers.host,
                  url: rawUrl,
                  authorization: request.headers.authorization,
                  contentType: request.headers["content-type"],
                  duration: request.headers["x-lazurio-authorization-duration"],
                  dpop: typeof request.headers.dpop === "string" ? request.headers.dpop : undefined,
                  nativeLease:
                    typeof request.headers["lazurio-native-lease"] === "string"
                      ? request.headers["lazurio-native-lease"]
                      : undefined,
                  gatewayDpop:
                    typeof request.headers["lazurio-gateway-dpop"] === "string"
                      ? request.headers["lazurio-gateway-dpop"]
                      : undefined,
                  orchestrationProtocol:
                    typeof request.headers[ORCHESTRATION_PROTOCOL_HEADER] === "string"
                      ? request.headers[ORCHESTRATION_PROTOCOL_HEADER]
                      : undefined,
                  cookie: request.headers.cookie,
                  origin: request.headers.origin,
                  body,
                });

                if (settings.redirectPath === pathOnly) {
                  response.writeHead(302, {
                    location: `https://${CHAT_HOST}/redirected`,
                    "set-cookie": "session=should-never-persist; HttpOnly",
                  });
                  response.end();
                  return;
                }
                const forcedStatus = settings.statusByPath[pathOnly];
                if (forcedStatus !== undefined) {
                  const code = settings.errorCodeByPath[pathOnly] ?? "forced_status";
                  response.writeHead(forcedStatus, {
                    "content-type": "application/json",
                    "x-lazurio-refusal": code,
                  });
                  response.end(JSON.stringify({ error: code }));
                  return;
                }

                // Always return a Set-Cookie header so tests prove cookies are never persisted or sent.
                const headers = {
                  "content-type": "application/json",
                  "set-cookie": "lazurio_remote=must-not-be-stored; Path=/; HttpOnly",
                };

                if (pathOnly === PAIRING_PATH) {
                  const sessionTtl =
                    settings.overridePairingSessionTtlMs ?? MAX_CHAT_SESSION_TTL_MS;
                  response.writeHead(200, headers);
                  if (settings.pairingReply) {
                    settings.pairingReply(String(request.headers.dpop), response);
                    return;
                  }
                  const gatewayPayload = settings.useOverridePairingGateway
                    ? settings.overridePairingGateway
                    : { version: SUPPORTED_GATEWAY_VERSION };
                  response.end(
                    JSON.stringify({
                      kind: "native-chat-pairing",
                      credential: "bootstrap-one-time-secret-01",
                      expiresAt: isoUtc(FIXED_NOW_MS + 60_000),
                      leaseExpiresAt: isoUtc(FIXED_NOW_MS + 240_000),
                      sessionExpiresAt: isoUtc(FIXED_NOW_MS + sessionTtl),
                      ...(gatewayPayload === undefined ? {} : { gateway: gatewayPayload }),
                    }),
                  );
                  return;
                }

                if (
                  settings.exchangeReply &&
                  (pathOnly === TOKEN_EXCHANGE_PATH || pathOnly === descriptorPath)
                ) {
                  settings.exchangeReply(pathOnly, response);
                  return;
                }
                if (pathOnly === TOKEN_EXCHANGE_PATH) {
                  response.writeHead(200, headers);
                  response.end(
                    JSON.stringify({
                      access_token: "dpop-access-secret-1",
                      issued_token_type: ACCESS_TOKEN_TYPE,
                      token_type: settings.overrideTokenType,
                      expires_in: 240,
                      scope: "orchestration:read orchestration:operate",
                    }),
                  );
                  return;
                }

                if (pathOnly === WS_TICKET_RPC_PATH || pathOnly === WS_TICKET_MEDIA_PATH) {
                  response.writeHead(200, headers);
                  response.end(
                    JSON.stringify({
                      ticket:
                        pathOnly === WS_TICKET_MEDIA_PATH
                          ? `media-${settings.wsTicketValue}`
                          : settings.wsTicketValue,
                      expiresAt: isoUtc(FIXED_NOW_MS + 30_000),
                    }),
                  );
                  return;
                }

                if (pathOnly === "/api/voice/transcribe") {
                  response.writeHead(200, {
                    "content-type": "application/octet-stream",
                    "set-cookie": "lazurio_remote=must-not-be-stored; Path=/; HttpOnly",
                  });
                  response.end(Buffer.concat([Buffer.from([0xaa, 0xbb]), bodyBytes]));
                  return;
                }

                if (pathOnly === CLIENT_REVOKE_PATH) {
                  response.writeHead(200, headers);
                  response.end(JSON.stringify({ revoked: true }));
                  return;
                }

                if (pathOnly === SHELL_SNAPSHOT_PATH) {
                  response.writeHead(200, headers);
                  const isCompactQuery = rawUrl.includes("omitOlderSettled=1");
                  if (isCompactQuery && settings.overrideCompactShellBody !== undefined) {
                    response.end(settings.overrideCompactShellBody);
                    return;
                  }
                  if (settings.overrideShellBody !== undefined) {
                    response.end(settings.overrideShellBody);
                    return;
                  }
                  response.end(
                    JSON.stringify({
                      schemaVersion: 1,
                      snapshotSequence: 7,
                      threads: [
                        {
                          id: "thread-older",
                          title: "  Starší vlákno  ",
                          archivedAt: null,
                          deletedAt: null,
                          updatedAt: "2026-12-09T09:00:00Z",
                          lineage: { parentThreadId: null, relationshipToParent: null },
                        },
                        {
                          id: "thread-newest",
                          title: "Plánování kvartálu",
                          archivedAt: null,
                          deletedAt: null,
                          updatedAt: "2026-12-09T11:00:00Z",
                          lineage: { parentThreadId: null, relationshipToParent: null },
                        },
                        {
                          id: "thread-fork",
                          title: "Větev návrhu",
                          archivedAt: null,
                          deletedAt: null,
                          updatedAt: "2026-12-09T10:30:00Z",
                          lineage: {
                            parentThreadId: "thread-newest",
                            relationshipToParent: "fork",
                          },
                        },
                        {
                          id: "thread-subagent",
                          title: "Subagent child",
                          archivedAt: null,
                          deletedAt: null,
                          updatedAt: "2026-12-09T11:30:00Z",
                          lineage: {
                            parentThreadId: "thread-newest",
                            relationshipToParent: "subagent",
                          },
                        },
                        {
                          id: "thread-sidechat",
                          title: "Side chat",
                          archivedAt: null,
                          deletedAt: null,
                          updatedAt: "2026-12-09T11:30:00Z",
                          lineage: {
                            parentThreadId: "thread-newest",
                            relationshipToParent: null,
                            sideChat: true,
                          },
                        },
                        {
                          id: "thread-workflow",
                          title: "Workflow step",
                          archivedAt: null,
                          deletedAt: null,
                          updatedAt: "2026-12-09T11:30:00Z",
                          lineage: {
                            parentThreadId: "thread-newest",
                            relationshipToParent: null,
                            workflowStep: true,
                          },
                        },
                        {
                          id: "thread-archived",
                          title: "Archived",
                          archivedAt: "2026-12-08T10:00:00Z",
                          deletedAt: null,
                          updatedAt: "2026-12-09T11:30:00Z",
                        },
                        {
                          id: "thread-deleted",
                          title: "Deleted",
                          archivedAt: null,
                          deletedAt: "2026-12-08T10:00:00Z",
                          updatedAt: "2026-12-09T11:30:00Z",
                        },
                        {
                          id: "thread-unsafe-title",
                          title: "bad\u0007control\u202etitle",
                          archivedAt: null,
                          deletedAt: null,
                          updatedAt: "2026-12-09T08:00:00Z",
                        },
                        { malformed: true },
                      ],
                      archivedThreads: [],
                      projects: [],
                    }),
                  );
                  return;
                }

                response.writeHead(404);
                response.end();
              });
            },
          );

          server.on("connection", (socket: NodeNet.Socket) => {
            sockets.add(socket);
            socket.on("close", () => sockets.delete(socket));
          });

          server.on("upgrade", (request: NodeHttp.IncomingMessage, socket: NodeNet.Socket) => {
            sockets.add(socket);
            socket.on("close", () => sockets.delete(socket));
            socket.on("error", () => {
              if (!socket.destroyed) socket.destroy();
            });
            const rawUrl = request.url ?? "/";
            const pathOnly = rawUrl.split("?")[0] ?? rawUrl;
            wsUpgradeUrls.push(rawUrl);
            requests.push({
              method: request.method ?? "GET",
              host: request.headers.host,
              url: rawUrl,
              authorization: request.headers.authorization,
              contentType: request.headers["content-type"],
              duration: request.headers["x-lazurio-authorization-duration"],
              dpop: typeof request.headers.dpop === "string" ? request.headers.dpop : undefined,
              nativeLease:
                typeof request.headers["lazurio-native-lease"] === "string"
                  ? request.headers["lazurio-native-lease"]
                  : undefined,
              gatewayDpop:
                typeof request.headers["lazurio-gateway-dpop"] === "string"
                  ? request.headers["lazurio-gateway-dpop"]
                  : undefined,
              orchestrationProtocol:
                typeof request.headers[ORCHESTRATION_PROTOCOL_HEADER] === "string"
                  ? request.headers[ORCHESTRATION_PROTOCOL_HEADER]
                  : undefined,
              cookie: request.headers.cookie,
              origin: request.headers.origin,
              body: "",
            });

            if (settings.redirectPath === pathOnly) {
              socket.end(
                "HTTP/1.1 302 Found\r\nLocation: https://evil.example.test/ws\r\nConnection: close\r\n\r\n",
              );
              return;
            }
            if (settings.wsUpgradeErrorCode !== undefined) {
              const errBody = JSON.stringify({ error: settings.wsUpgradeErrorCode });
              socket.end(
                [
                  "HTTP/1.1 401 Unauthorized",
                  "Content-Type: application/json",
                  `X-Lazurio-Refusal: ${settings.wsUpgradeErrorCode}`,
                  `Content-Length: ${Buffer.byteLength(errBody)}`,
                  "Connection: close",
                  "",
                  errBody,
                ].join("\r\n"),
              );
              return;
            }

            // Mirror T3 server's protocol gate on /ws: missing or mismatched orchestrationProtocol -> 426.
            const parsedUpgradeUrl = new URL(`https://${CHAT_HOST}${rawUrl}`);
            if (
              pathOnly === WS_PATH &&
              parsedUpgradeUrl.searchParams.get("orchestrationProtocol") !==
                settings.expectedOrchestrationProtocol
            ) {
              socket.end(
                'HTTP/1.1 426 Upgrade Required\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"code":"orchestration_protocol_incompatible"}',
              );
              return;
            }

            const key = request.headers["sec-websocket-key"];
            if (typeof key !== "string") {
              socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
              return;
            }
            const accept = NodeCrypto.createHash("sha1")
              .update(`${key}${WS_GUID}`)
              .digest("base64");
            socket.write(
              [
                "HTTP/1.1 101 Switching Protocols",
                "Upgrade: websocket",
                "Connection: Upgrade",
                `Sec-WebSocket-Accept: ${accept}`,
                "",
                "",
              ].join("\r\n"),
            );

            let wsBuffer: Buffer = Buffer.alloc(0);
            socket.on("data", (chunk: Buffer) => {
              wsBuffer = Buffer.concat([wsBuffer, chunk]);
              while (wsBuffer.length >= 2) {
                const opcode = (wsBuffer[0] ?? 0) & 0x0f;
                const masked = ((wsBuffer[1] ?? 0) & 0x80) !== 0;
                let length = (wsBuffer[1] ?? 0) & 0x7f;
                let offset = 2;
                if (length === 126) {
                  if (wsBuffer.length < 4) return;
                  length = wsBuffer.readUInt16BE(2);
                  offset = 4;
                } else if (length === 127) {
                  if (wsBuffer.length < 10) return;
                  length = Number(wsBuffer.readBigUInt64BE(2));
                  offset = 10;
                }
                const maskLen = masked ? 4 : 0;
                if (wsBuffer.length < offset + maskLen + length) return;
                const mask = masked ? wsBuffer.subarray(offset, offset + 4) : undefined;
                const raw = Buffer.from(
                  wsBuffer.subarray(offset + maskLen, offset + maskLen + length),
                );
                wsBuffer = wsBuffer.subarray(offset + maskLen + length);
                if (mask !== undefined) {
                  for (let index = 0; index < raw.length; index += 1) {
                    raw[index] = (raw[index] ?? 0) ^ (mask[index % 4] ?? 0);
                  }
                }
                if (opcode === 0x8) {
                  Queue.offerUnsafe(wsClientCloseFrames, {
                    payloadLength: raw.length,
                    code: raw.length >= 2 ? raw.readUInt16BE(0) : undefined,
                    reason: raw.length > 2 ? raw.subarray(2).toString("utf8") : "",
                  });
                  socket.end(encodeServerFrame(0x8, raw));
                  return;
                }
                if (opcode === 0x1) {
                  const text = raw.toString("utf8");
                  wsReceivedMessages.push(text);
                  socket.write(encodeServerFrame(0x1, Buffer.from(`ack:${text}`, "utf8")));
                }
                if (opcode === 0x2) {
                  const binaryCopy = new Uint8Array(raw);
                  wsReceivedBinary.push(binaryCopy);
                  socket.write(encodeServerFrame(0x2, Buffer.concat([Buffer.from([0x5a]), raw])));
                }
              }
            });

            if (settings.wsMode === "masked-frame") {
              socket.write(
                encodeServerFrame(0x1, Buffer.from("bad", "utf8"), { fin: true, masked: true }),
              );
              return;
            }
            if (settings.wsMode === "orphan-continuation") {
              socket.write(encodeServerFrame(0x0, Buffer.from("orphan", "utf8"), { fin: true }));
              return;
            }
            if (settings.wsMode === "oversized-fragment") {
              const halfMeg = Buffer.alloc(600 * 1024, 0x61);
              socket.write(encodeServerFrame(0x1, halfMeg, { fin: false }));
              socket.write(encodeServerFrame(0x0, halfMeg, { fin: true }));
              return;
            }
            if (settings.wsMode === "empty-close") {
              socket.write(encodeServerFrame(0x8, new Uint8Array(0)));
              return;
            }
            if (settings.wsMode === "peer-close-4403") {
              const reasonBytes = Buffer.from("lease revoked", "utf8");
              const closePayload = Buffer.alloc(2 + reasonBytes.length);
              closePayload.writeUInt16BE(4403, 0);
              reasonBytes.copy(closePayload, 2);
              socket.write(encodeServerFrame(0x8, closePayload));
              return;
            }
            if (settings.wsMode === "fragmented") {
              socket.write(encodeServerFrame(0x1, Buffer.from("hello ", "utf8"), { fin: false }));
              socket.write(encodeServerFrame(0x0, Buffer.from("tailnet", "utf8"), { fin: true }));
            }
          });

          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
              throw new Error("unexpected TLS server address");
            }
            resume(
              Effect.succeed({
                server,
                harness: {
                  port: address.port,
                  ca: certificate.cert,
                  requests,
                  wsUpgradeUrls,
                  wsReceivedMessages,
                  wsReceivedBinary,
                  wsClientCloseFrames,
                  settings,
                },
              }),
            );
          });
        },
      ),
      ({ server }) =>
        Effect.sync(() => {
          server.closeAllConnections();
          server.close();
        }),
    ).pipe(Effect.map(({ harness }) => harness));
  });

interface ProxyHarness {
  readonly endpoint: ProxyEndpoint;
  readonly connectTargets: Array<string>;
  readonly authFailures: Array<string>;
  readonly shutdown: () => Effect.Effect<void>;
}

// Local loopback HTTP CONNECT proxy requiring per-start Basic auth and tunneling allowed
// unresolvable *.lazurio.io hosts to the local TLS test upstream.
const startConnectProxy = (options: {
  readonly username: string;
  readonly password: string;
  readonly upstreamPort: number;
  readonly allowedHosts: ReadonlySet<string>;
}) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly server: NodeHttp.Server; readonly harness: ProxyHarness }>(
      (resume) => {
        const connectTargets: Array<string> = [];
        const authFailures: Array<string> = [];
        const expectedAuth = `Basic ${Buffer.from(`${options.username}:${options.password}`, "utf8").toString("base64")}`;
        const activeSockets = new Set<NodeNet.Socket>();

        const server = NodeHttp.createServer((_req, res) => {
          res.writeHead(405);
          res.end();
        });

        server.on(
          "connect",
          (request: NodeHttp.IncomingMessage, clientSocket: NodeNet.Socket, head: Buffer) => {
            activeSockets.add(clientSocket);
            clientSocket.on("close", () => activeSockets.delete(clientSocket));
            const target = request.url ?? "";
            connectTargets.push(target);
            const authHeader = request.headers["proxy-authorization"];
            if (authHeader !== expectedAuth) {
              authFailures.push(target);
              clientSocket.end(
                'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="tailnet"\r\n\r\n',
              );
              return;
            }
            const host = target.split(":")[0] ?? "";
            if (!options.allowedHosts.has(host)) {
              clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
              return;
            }
            const upstream = NodeNet.connect({ host: "127.0.0.1", port: options.upstreamPort });
            activeSockets.add(upstream);
            upstream.on("close", () => activeSockets.delete(upstream));
            upstream.on("connect", () => {
              clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
              if (head.length > 0) upstream.write(head);
              upstream.pipe(clientSocket);
              clientSocket.pipe(upstream);
            });
            upstream.on("error", () => {
              if (!clientSocket.destroyed) clientSocket.destroy();
            });
            clientSocket.on("error", () => {
              if (!upstream.destroyed) upstream.destroy();
            });
          },
        );

        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          if (address === null || typeof address === "string") {
            throw new Error("unexpected proxy address");
          }
          const endpoint = create(ProxyEndpointSchema, {
            host: "127.0.0.1",
            port: address.port,
            username: options.username,
            password: options.password,
          });
          const shutdown = () =>
            Effect.callback<void>((done) => {
              for (const socket of activeSockets) socket.destroy();
              server.close(() => done(Effect.void));
            });
          resume(
            Effect.succeed({
              server,
              harness: { endpoint, connectTargets, authFailures, shutdown },
            }),
          );
        });
      },
    ),
    ({ server }) =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  ).pipe(Effect.map(({ harness }) => harness));

const decodeJwtParts = (jwt: string) => {
  const [rawHeader, rawPayload, rawSig] = jwt.split(".");
  assert.isDefined(rawHeader);
  assert.isDefined(rawPayload);
  assert.isDefined(rawSig);
  const header = JSON.parse(Buffer.from(rawHeader ?? "", "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
  const payload = JSON.parse(Buffer.from(rawPayload ?? "", "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
  return { header, payload };
};

const digest = (text: string) => NodeCrypto.hash("sha256", text, "base64url");
const selection = {
  authSessionId: "test-session",
  environmentId: "33333333-3333-4333-8333-333333333333",
  subject: "11111111-1111-4111-8111-111111111111",
  organization: "22222222-2222-4222-8222-222222222222",
  grant: "assignee",
  origin: TARGET.chatOrigin,
} as const;
const answerFor = (proof: string) => ({
  kind: "native-chat-pairing",
  credential: "synthetic-bootstrap",
  expiresAt: isoUtc(FIXED_NOW_MS + 60_123),
  leaseExpiresAt: isoUtc(FIXED_NOW_MS + 240_000).replace(".000Z", "Z"),
  sessionExpiresAt: isoUtc(FIXED_NOW_MS + MAX_CHAT_SESSION_TTL_MS),
  gateway: { version: 1 },
  authorization: {
    version: 1,
    hosting: "environment-example",
    origin: selection.origin,
    subject: selection.subject,
    organization: selection.organization,
    grant: selection.grant,
    authorization_duration: "v1:" + digest("duration"),
    authorization_duration_continuity: "proven",
    pairingAttemptHash: digest(String(decodeJwtParts(proof).payload["jti"])),
  },
});

const otherHost = "t3code.env-02.example.lazurio.io";
const thirdHost = "t3code.env-03.example.lazurio.io";
const pairingFixture = Effect.gen(function* () {
  const hosts = [CHAT_HOST, otherHost, thirdHost];
  const upstream = yield* startUpstreamTlsServer(hosts);
  const proxy = yield* startConnectProxy({
    username: "test",
    password: "synthetic",
    upstreamPort: upstream.port,
    allowedHosts: new Set(hosts),
  });
  const options = {
    proxyFor: (host: string) => proxyForHost(TAILNETS, proxy.endpoint, host),
    tlsCa: upstream.ca,
    nowMs: Effect.succeed(FIXED_NOW_MS),
  };
  const key = yield* generateDpopKeyPair();
  const attempt = { selection, key, pairingToken: Redacted.make("synthetic-token") };
  upstream.settings.pairingReply = (proof, response) =>
    response.end(JSON.stringify(answerFor(proof)));
  const pair = () => {
    const fresh = { ...attempt };
    return pairNativeChatV1(options, fresh, () => fresh);
  };
  return { upstream, proxy, options, attempt, pair };
});

const checkHidden = (value: unknown, proof: string) => {
  const output = [String(value), JSON.stringify(value), Inspectable.toStringUnknown(value)].join(
    " ",
  );
  for (const secret of [
    "synthetic-token",
    "synthetic-bootstrap",
    "synthetic_error",
    CHAT_HOST,
    selection.subject,
    selection.authSessionId,
    digest("duration"),
    proof,
    String(decodeJwtParts(proof).payload["jti"]),
  ])
    assert.isFalse(output.includes(secret));
};

describe("isolated native v1 pairing", () => {
  it.live(
    "binds the signed POST to its original key and nonce and returns only a redacted intermediate",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { pair, proxy, upstream, attempt } = yield* pairingFixture;
          const result = yield* pair();
          assert.isTrue(Redacted.isRedacted(result));
          const { host, pairing } = Redacted.value(result);
          assert.strictEqual(proxy.connectTargets.length, 1);
          assert.strictEqual(upstream.requests.length, 1);
          const request = upstream.requests[0];
          assert.isTrue(request?.method === "POST" && request.url === PAIRING_PATH);
          assert.isTrue(
            request?.duration === "v1" && request.authorization === "Bearer synthetic-token",
          );
          assert.isTrue(
            request?.cookie === undefined && request?.origin === undefined && request?.body === "",
          );
          const proof = request?.dpop ?? "";
          const { header, payload } = decodeJwtParts(proof);
          const [h, p, s] = proof.split(".");
          const jwk = attempt.key.publicJwk;
          assert.isTrue(
            NodeCrypto.verify(
              "sha256",
              Buffer.from(h + "." + p),
              {
                key: NodeCrypto.createPublicKey({ format: "jwk", key: { ...jwk } }),
                dsaEncoding: "ieee-p1363",
              },
              Buffer.from(s ?? "", "base64url"),
            ),
          );
          assert.isTrue(header["alg"] === "ES256" && header["typ"] === "dpop+jwt");
          assert.isTrue(JSON.stringify(header["jwk"]) === JSON.stringify(jwk));
          assert.isTrue(
            payload["htm"] === "POST" && payload["htu"] === selection.origin + PAIRING_PATH,
          );
          assert.isTrue(
            payload["ath"] === digest("synthetic-token") && typeof payload["jti"] === "string",
          );
          assert.isTrue(host.pairingAttemptHash === digest(String(payload["jti"])));
          assert.isTrue(
            host.jkt === digest(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })),
          );
          assert.isTrue(
            host.environmentId === selection.environmentId &&
              host.authSessionId === selection.authSessionId,
          );
          assert.isTrue(Redacted.value(pairing.credential) === "synthetic-bootstrap");
          assert.strictEqual(pairing.expiresAtMs, FIXED_NOW_MS + 60_123);
          assert.strictEqual(pairing.leaseExpiresAtMs, FIXED_NOW_MS + 240_000);
          assert.strictEqual(pairing.sessionExpiresAtMs, FIXED_NOW_MS + MAX_CHAT_SESSION_TTL_MS);
          assert.deepStrictEqual(Object.keys(Redacted.value(result)).sort(), ["host", "pairing"]);
          checkHidden(result, proof);
          const next = Redacted.value(yield* pair());
          assert.isTrue(
            next.host.jkt === host.jkt && next.host.pairingAttemptHash !== host.pairingAttemptHash,
          );
          upstream.settings.pairingReply = (_, response) =>
            response.end(JSON.stringify(answerFor(proof)));
          yield* Effect.flip(pair());
        }),
      ),
  );

  it.live(
    "preserves explicit unverified decisions without inferring access or continuity from null",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { options, attempt, upstream } = yield* pairingFixture;
          for (const [continuity, organization, grant] of [
            ["unverified_legacy_personal", null, "assignee"],
            ["unverified_legacy_issuer", selection.organization, "assignee"],
            ["unverified_github_only", "123", "team-member"],
          ] as const) {
            const fresh = { ...attempt, selection: { ...selection, organization, grant } };
            upstream.settings.pairingReply = (proof, response) => {
              const a = answerFor(proof);
              response.end(
                JSON.stringify({
                  ...a,
                  expiresAt: a.leaseExpiresAt,
                  sessionExpiresAt: a.leaseExpiresAt,
                  authorization: {
                    ...a.authorization,
                    organization,
                    grant,
                    authorization_duration: null,
                    authorization_duration_continuity: continuity,
                  },
                }),
              );
            };
            const result = Redacted.value(yield* pairNativeChatV1(options, fresh, () => fresh));
            assert.isNull(result.pairing.authorization.authorization_duration);
            assert.strictEqual(
              result.pairing.authorization.authorization_duration_continuity,
              continuity,
            );
            assert.deepStrictEqual(Object.keys(result).sort(), ["host", "pairing"]);
          }
        }),
      ),
  );

  it.live(
    "rejects incomplete, ambiguous, swapped and out-of-bounds replies without a second request",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { pair, upstream } = yield* pairingFixture;
          const change: Array<(a: ReturnType<typeof answerFor>) => unknown> = [
            ...[
              "kind",
              "credential",
              "expiresAt",
              "leaseExpiresAt",
              "sessionExpiresAt",
              "gateway",
              "authorization",
            ].map((key) => (a: ReturnType<typeof answerFor>) => ({ ...a, [key]: undefined })),
            (a) => ({ ...a, extra: true }),
            (a) => ({ ...a, kind: "other" }),
            (a) => ({ ...a, gateway: { version: 2 } }),
            (a) => ({ ...a, gateway: { version: 1, extra: true } }),
            (a) => ({ ...a, credential: "  " }),
            (a) => ({ ...a, authorization: null }),
            (a) => ({ ...a, authorization: { ...a.authorization, organization: undefined } }),
            (a) => ({
              ...a,
              authorization: { ...a.authorization, authorization_duration: undefined },
            }),
            ...[
              { subject: selection.environmentId },
              { organization: null },
              { organization: selection.subject },
              { grant: "team-member" },
              { origin: selection.origin + "/" },
              { hosting: "" },
              { version: 2 },
              { pairingAttemptHash: digest("different") },
              { jkt: digest("key") },
              { authorization_duration: null },
              { authorization_duration: "v1:bad" },
              { authorization_duration_continuity: "unknown" },
              { authorization_duration_continuity: "unverified_legacy_issuer" },
              {
                authorization_duration: null,
                authorization_duration_continuity: "unverified_legacy_personal",
              },
              {
                authorization_duration: null,
                authorization_duration_continuity: "unverified_github_only",
              },
            ].map((patch) => (a: ReturnType<typeof answerFor>) => ({
              ...a,
              authorization: { ...a.authorization, ...patch },
            })),
            (a) => ({ ...a, expiresAt: isoUtc(FIXED_NOW_MS) }),
            (a) => ({ ...a, expiresAt: isoUtc(FIXED_NOW_MS + 240_001) }),
            (a) => ({ ...a, sessionExpiresAt: isoUtc(FIXED_NOW_MS + 239_999) }),
            (a) => ({ ...a, leaseExpiresAt: isoUtc(FIXED_NOW_MS + 300_001) }),
            (a) => ({
              ...a,
              sessionExpiresAt: isoUtc(FIXED_NOW_MS + MAX_CHAT_SESSION_TTL_MS + 60_001),
            }),
            (a) => ({ ...a, expiresAt: a.expiresAt.replace("Z", "+00:00") }),
            (a) => ({ ...a, leaseExpiresAt: a.leaseExpiresAt.replace("Z", ".0Z") }),
            (a) => ({ ...a, sessionExpiresAt: a.sessionExpiresAt.replace("Z", "0Z") }),
          ];
          for (const mutate of change) {
            upstream.settings.pairingReply = (proof, response) =>
              response.end(JSON.stringify(mutate(answerFor(proof))));
            const error = yield* Effect.flip(pair());
            assert.strictEqual(error.reason, "invalid-response");
          }
          assert.strictEqual(upstream.requests.length, change.length);
        }),
      ),
  );
  it.live("rejects duplicate members and a calendar rollover even within the validity window", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { pair, options, upstream, attempt } = yield* pairingFixture;
        upstream.settings.pairingReply = (proof, response) =>
          response.end(
            JSON.stringify(answerFor(proof)).replace('"version":1', '"version":0,"version":1'),
          );
        yield* Effect.flip(pair());
        const march = Date.parse("2026-03-01T00:00:00Z");
        upstream.settings.pairingReply = (proof, response) =>
          response.end(
            JSON.stringify({
              ...answerFor(proof),
              expiresAt: "2026-02-29T00:01:00Z",
              leaseExpiresAt: isoUtc(march + 120_000),
              sessionExpiresAt: isoUtc(march + 240_000),
            }),
          );
        yield* Effect.flip(
          pairNativeChatV1({ ...options, nowMs: Effect.succeed(march) }, attempt, () => attempt),
        );
      }),
    ),
  );

  it.live("refuses stale, malformed or wiped host inputs before CONNECT", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { proxy, options, attempt } = yield* pairingFixture;
        for (const patch of [
          { origin: selection.origin + "/" },
          { origin: "http://example.invalid" },
          { subject: "other" },
          { environmentId: "" },
          { organization: "001" },
          { authSessionId: " " },
        ]) {
          const fresh = { ...attempt, selection: { ...selection, ...patch } };
          yield* Effect.flip(pairNativeChatV1(options, fresh, () => fresh));
        }
        yield* Effect.flip(pairNativeChatV1(options, attempt, () => ({ ...attempt })));
        const forged = { ...attempt, key: { ...attempt.key, thumbprint: digest("other") } };
        yield* Effect.flip(pairNativeChatV1(options, forged, () => forged));
        Redacted.wipeUnsafe(attempt.pairingToken);
        yield* Effect.flip(pairNativeChatV1(options, attempt, () => attempt));
        assert.strictEqual(proxy.connectTargets.length, 0);
      }),
    ),
  );

  it.live("handles a token wiped during route selection before signing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { options, attempt, proxy } = yield* pairingFixture;
        const proxyFor = (host: string) => {
          Redacted.wipeUnsafe(attempt.pairingToken);
          return options.proxyFor(host);
        };
        const error = yield* Effect.flip(
          pairNativeChatV1({ ...options, proxyFor }, attempt, () => attempt),
        );
        assert.strictEqual(error.reason, "invalid-response");
        assert.strictEqual(proxy.connectTargets.length, 0);
      }),
    ),
  );

  it.live("does not send credentials when the attempt ends while opening the tunnel", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { options, attempt, proxy, upstream } = yield* pairingFixture;
        let active = true;
        const current = () => {
          if (proxy.connectTargets.length > 0) active = false;
          return active ? attempt : undefined;
        };
        yield* Effect.flip(pairNativeChatV1(options, attempt, current));
        assert.strictEqual(proxy.connectTargets.length, 1);
        assert.strictEqual(upstream.requests.length, 0);
      }),
    ),
  );

  it.live("never retries a refusal, follows a redirect or reflects gateway details", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { pair, upstream } = yield* pairingFixture;
        upstream.settings.errorCodeByPath[PAIRING_PATH] = "synthetic_error";
        for (const status of [401, 403, 409, 503, 302]) {
          upstream.settings.statusByPath[PAIRING_PATH] = status;
          const error = yield* Effect.flip(pair());
          assert.strictEqual(error.status, status);
          checkHidden(error, upstream.requests.at(-1)?.dpop ?? "");
        }
        assert.strictEqual(upstream.requests.length, 5);
        assert.isTrue(
          upstream.requests.every((r) => r.duration === "v1" && r.url === PAIRING_PATH),
        );
      }),
    ),
  );

  it.live("rechecks the current attempt, credential lifetime and live key on delivery", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { options, attempt, upstream } = yield* pairingFixture;
        for (const action of ["replace", "cancel", "expire", "mutate", "wipe", "destroy"]) {
          const fresh = {
            ...attempt,
            selection: { ...selection, authSessionId: String(selection.authSessionId) },
            pairingToken: Redacted.make("synthetic-token"),
          };
          let current: typeof fresh | undefined = fresh;
          let now = FIXED_NOW_MS;
          upstream.settings.pairingReply = (proof, response) => {
            if (action === "replace") current = { ...fresh };
            if (action === "cancel") current = undefined;
            if (action === "expire") now += 60_123;
            if (action === "mutate") fresh.selection.authSessionId = "next-session";
            if (action === "wipe") Redacted.wipeUnsafe(fresh.pairingToken);
            if (action === "destroy") fresh.key.destroy();
            response.end(JSON.stringify(answerFor(proof)));
          };
          yield* Effect.flip(
            pairNativeChatV1({ ...options, nowMs: Effect.sync(() => now) }, fresh, () => current),
          );
        }
        assert.strictEqual(upstream.requests.length, 6);
      }),
    ),
  );

  it.live("interrupting an in-flight pairing closes the socket without waiting for a reply", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { upstream, pair } = yield* pairingFixture;
        const arrived = Promise.withResolvers<void>();
        const closed = Promise.withResolvers<void>();
        upstream.settings.pairingReply = (_, response) => {
          response.once("close", () => closed.resolve());
          arrived.resolve();
        };
        const pending = yield* pair().pipe(Effect.forkChild);
        yield* Effect.promise(() => arrived.promise);
        yield* Fiber.interrupt(pending);
        yield* Effect.promise(() => closed.promise);
        assert.strictEqual(upstream.requests.length, 1);
      }),
    ),
  );
});

const descriptorPath = "/.well-known/t3/environment";
const confirmationHeader = "X-Lazurio-Native-Chat-Confirmation";
const installation = "44444444-4444-4444-8444-444444444444";
const code = "ABCD2345EFGH";
const grant = {
  access_token: "synthetic-access",
  issued_token_type: ACCESS_TOKEN_TYPE,
  token_type: "DPoP",
  expires_in: 230,
  scope: "orchestration:read orchestration:operate",
};
const description = {
  environmentId: installation,
  label: "Example",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "1.0.0",
  capabilities: { repositoryIdentity: false, future: [{ "a:b": 'escaped " key' }] },
  future: { environmentId: selection.environmentId },
};

type Previous = { installationId: string; sessionExpiresAtMs: number } | null;
const verified: ChatAccountSnapshot = {
  status: "verified",
  account: Option.some({ issuer: "https://issuer.example", subject: selection.subject }),
  sessionId: Option.some(selection.authSessionId),
};
const exchangeFixture = Effect.gen(function* () {
  const { upstream, proxy, options, attempt } = yield* pairingFixture;
  const state = {
    now: FIXED_NOW_MS,
    authSessionId: String(selection.authSessionId),
    reassigned: false,
    service: false,
    t: installation,
    d: String(selection.environmentId),
    origin: selection.origin,
    account: Effect.succeed(verified),
    retiredD: undefined as string | undefined,
    previous: null as Previous,
    seconds: 230,
    changeField: -1,
    personal: false,
    exchange: undefined as
      | ((response: NodeHttp.ServerResponse, confirmation: string) => void)
      | undefined,
    describe: undefined as ((response: NodeHttp.ServerResponse) => void) | undefined,
    onCheck: () => {},
    active: true,
    replace: false,
  };
  let confirmation = "";
  upstream.settings.pairingReply = (proof, response) => {
    const base = answerFor(proof);
    base.authorization.origin = state.origin;
    if (state.reassigned)
      base.authorization.authorization_duration = "v1:" + digest("new assignment");
    const a = state.personal
      ? {
          ...base.authorization,
          organization: null,
          authorization_duration: null,
          authorization_duration_continuity: "unverified_legacy_personal",
        }
      : state.service
        ? { ...base.authorization, grant: "service" }
        : base.authorization;
    const answer = { ...base, credential: code, authorization: a };
    const { crv, kty, x, y } = attempt.key.publicJwk;
    const fields: Array<string | number | null> = [
      "lazurio.native-chat.exchange.v2",
      a.pairingAttemptHash,
      digest(JSON.stringify({ crv, kty, x, y })),
      a.hosting,
      a.origin,
      a.subject,
      a.organization,
      a.grant,
      a.authorization_duration_continuity,
      a.authorization_duration,
      Date.parse(answer.expiresAt),
      Date.parse(answer.leaseExpiresAt),
      Date.parse(answer.sessionExpiresAt),
      digest(answer.credential),
      digest(grant.access_token),
      state.seconds,
      state.t,
    ];
    if (state.changeField >= 0) fields[state.changeField] = "substitute";
    confirmation = "v2." + digest(JSON.stringify(fields));
    response.end(JSON.stringify(answer));
  };
  upstream.settings.exchangeReply = (path, response) => {
    response.setHeader("Content-Type", "application/json");
    if (path === TOKEN_EXCHANGE_PATH) {
      if (state.exchange) return state.exchange(response, confirmation);
      response.setHeader(confirmationHeader.toLowerCase(), confirmation);
      response.end(JSON.stringify({ ...grant, expires_in: state.seconds }));
    } else {
      if (state.describe) return state.describe(response);
      response.end(JSON.stringify({ ...description, environmentId: state.t }));
    }
  };
  const currentAccount = Effect.suspend(() => state.account);
  const make = () => {
    const fresh = {
      ...attempt,
      previous: state.previous,
      selection: {
        ...selection,
        environmentId: state.d,
        authSessionId: state.authSessionId,
        grant: state.service ? ("service" as const) : selection.grant,
        origin: state.origin,
        organization: state.personal ? null : selection.organization,
      },
    };
    return exchangeNativeChatV1(
      { ...options, nowMs: Effect.sync(() => state.now) },
      fresh,
      () => {
        state.onCheck();
        return !state.active || state.retiredD === fresh.selection.environmentId
          ? undefined
          : state.replace
            ? { ...fresh }
            : fresh;
      },
      currentAccount,
    );
  };
  const requests = upstream.requests;
  const checkRequests = (start: number, count: number) => {
    const seen = requests.slice(start);
    assert.strictEqual(seen.length, count);
    const proofs = new Set<string>();
    for (const [i, r] of seen.entries()) {
      assert.isTrue(r.url === [PAIRING_PATH, TOKEN_EXCHANGE_PATH, descriptorPath][i]);
      assert.isTrue(r.host === CHAT_HOST && r.method === (i === 2 ? "GET" : "POST"));
      assert.isTrue(
        r.cookie === undefined &&
          r.origin === undefined &&
          r.nativeLease === undefined &&
          r.gatewayDpop === undefined,
      );
      assert.isTrue(r.duration === (i === 0 ? "v1" : undefined));
      assert.isTrue(
        r.authorization === ["Bearer synthetic-token", undefined, "DPoP " + grant.access_token][i],
      );
      const proof = r.dpop ?? "";
      const { header, payload } = decodeJwtParts(proof);
      assert.isTrue(payload["htu"] === selection.origin + r.url && payload["htm"] === r.method);
      assert.isTrue(
        payload["ath"] === [digest("synthetic-token"), undefined, digest(grant.access_token)][i],
      );
      assert.isTrue(JSON.stringify(header["jwk"]) === JSON.stringify(attempt.key.publicJwk));
      const [h, p, sig] = proof.split(".");
      assert.isTrue(
        NodeCrypto.verify(
          "sha256",
          Buffer.from(h + "." + p),
          {
            key: NodeCrypto.createPublicKey({ format: "jwk", key: { ...attempt.key.publicJwk } }),
            dsaEncoding: "ieee-p1363",
          },
          Buffer.from(sig ?? "", "base64url"),
        ),
      );
      assert.isTrue(typeof payload["jti"] === "string");
      proofs.add(String(payload["jti"]));
      if (i === 1) {
        assert.isTrue(r.contentType === "application/x-www-form-urlencoded");
        assert.isTrue(
          r.body ===
            new URLSearchParams({
              grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
              subject_token: code,
              subject_token_type: BOOTSTRAP_TOKEN_TYPE,
              requested_token_type: ACCESS_TOKEN_TYPE,
            }).toString(),
        );
      } else assert.isTrue(r.body === "");
    }
    assert.strictEqual(proofs.size, count);
  };
  const hidden = (value: unknown) => {
    const output = [String(value), JSON.stringify(value), Inspectable.toStringUnknown(value)].join(
      " ",
    );
    for (const field of [
      confirmation,
      code,
      grant.access_token,
      installation,
      selection.subject,
      CHAT_HOST,
      "synthetic_error",
    ]) {
      if (field) assert.isFalse(output.includes(field));
    }
  };
  const refuse = (count: number) =>
    Effect.gen(function* () {
      const start = requests.length;
      const error = yield* Effect.flip(make());
      hidden(error);
      checkRequests(start, count);
    });
  const clock = yield* Clock.Clock;
  const withClock = Effect.provideService(Clock.Clock, {
    currentTimeMillisUnsafe: () => state.now,
    currentTimeMillis: Effect.sync(() => state.now),
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
    currentTimeNanos: clock.currentTimeNanos,
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    sleep: (duration) => clock.sleep(duration),
  });
  const select = (
    exchanges: readonly Effect.Success<ReturnType<typeof make>>[],
    registered: readonly string[] = [],
  ) => selectNativeChatBindings(currentAccount, () => ({ exchanges, registered })).pipe(withClock);
  return {
    currentAccount,
    withClock,
    upstream,
    proxy,
    attempt,
    state,
    make,
    checkRequests,
    hidden,
    refuse,
    select,
  };
});

describe("protected native Chat operations", () => {
  const pair = Effect.gen(function* () {
    const { state, make, select, currentAccount, withClock } = yield* exchangeFixture;
    const x = yield* make();
    state.d = "55555555-5555-4555-8555-555555555555";
    state.t = "other";
    state.origin = "https://" + otherHost;
    const y = yield* make();
    const [first, second] = yield* select([x, y]);
    if (!first || !second) throw Error("missing original bindings");
    state.d = selection.environmentId;
    state.t = installation;
    state.origin = selection.origin;
    const snapshot = { exchanges: [x, y], registered: new Array<string>() };
    const calls: string[] = [];
    const run = (
      target: NativeChatTarget,
      name: string,
      wait = Effect.void,
      current = () => true,
    ) =>
      runBoundChatOperation(
        currentAccount,
        () => snapshot,
        target,
        current,
        wait,
        () => {
          calls.push(name);
        },
      ).pipe(withClock);
    return {
      X: { receipt: x, binding: first },
      Y: { receipt: y, binding: second },
      snapshot,
      state,
      make,
      select,
      calls,
      run,
    };
  });

  it.live("does not apply an old operation to a replacement with identical IDs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const change of ["reassign", "same", "rotate"] as const) {
          const { X, Y, snapshot, state, make, select, calls, run } = yield* pair;
          const waiting = Promise.withResolvers<void>();
          const resume = Promise.withResolvers<void>();
          const original = { ...X };
          const pending = yield* Effect.forkChild(
            run(
              original,
              "old X",
              Effect.promise(() => {
                waiting.resolve();
                return resume.promise;
              }),
            ),
          );
          yield* Effect.promise(() => waiting.promise);
          retireNativeChatExchange(X.receipt);
          snapshot.exchanges = [Y.receipt];
          if (change === "rotate")
            state.previous = {
              installationId: installation,
              sessionExpiresAtMs: state.now + 30000,
            };
          if (change === "reassign") state.reassigned = true;
          const receipt = yield* make();
          snapshot.exchanges = [Y.receipt, X.receipt, receipt];
          const [binding, kept] = yield* select(snapshot.exchanges);
          if (!binding) throw Error("missing replacement");
          assert.isTrue(binding !== X.binding && kept === Y.binding);
          assert.deepStrictEqual(Redacted.value(binding), Redacted.value(X.binding));
          assert.strictEqual(
            Redacted.value(receipt).authorization.authorization_duration ===
              Redacted.value(X.receipt).authorization.authorization_duration,
            change !== "reassign",
          );
          original.receipt = receipt;
          original.binding = binding;
          resume.resolve();
          yield* Fiber.join(pending);
          assert.strictEqual(calls.length, 0);
          const fresh = run({ receipt, binding }, "new X");
          assert.strictEqual(yield* fresh, "applied");
          assert.strictEqual(yield* fresh, "skipped");
          yield* run(Y, "Y");
          assert.deepStrictEqual(calls, ["new X", "Y"]);
        }
      }),
    ),
  );

  it.live(
    "refuses copies, crossed pairs, service access, missing continuity and withdrawn attempts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { X, Y, run, state, make, snapshot, select, calls } = yield* pair;
          const copy = Redacted.make({ ...Redacted.value(X.receipt) });
          snapshot.exchanges.unshift(copy);
          yield* run({ ...X, receipt: copy }, "copy");
          yield* run(
            { ...X, binding: Redacted.make({ ...Redacted.value(X.binding) }) },
            "copied pair",
          );
          yield* run({ ...Y, binding: X.binding }, "cross");
          yield* run(
            X,
            "released",
            Effect.sync(() => retireNativeChatExchange(X.receipt)),
          );
          yield* run(X, "reused");
          state.personal = true;
          const receipt = yield* make();
          snapshot.exchanges = [receipt, Y.receipt];
          const [binding, kept] = yield* select(snapshot.exchanges);
          if (!binding) throw Error("missing fresh binding");
          assert.isTrue(
            kept === Y.binding &&
              Redacted.value(receipt).authorization.authorization_duration === null,
          );
          yield* run({ receipt, binding }, "legacy recovery");
          state.personal = false;
          state.service = true;
          const service = yield* make();
          snapshot.exchanges = [service, Y.receipt];
          const [other] = yield* select(snapshot.exchanges);
          if (!other || other === Y.binding) throw Error("missing service fixture");
          yield* run({ receipt: service, binding: other }, "service");
          yield* run(Y, "Y");
          assert.deepStrictEqual(calls, ["Y"]);
        }),
      ),
  );

  it.live(
    "uses the complete live snapshot after each wait and checks time and document again",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          for (const change of [
            "collision",
            "expired",
            "document",
            "account",
            "wiped",
            "binding",
            "attempt",
          ]) {
            const { X, Y, run, state, snapshot, calls } = yield* pair;
            let present = true;
            yield* run(
              X,
              "late",
              Effect.sync(() => {
                if (change === "collision") snapshot.registered.push(installation);
                if (change === "expired") state.now = Redacted.value(X.receipt).validUntilMs;
                if (change === "document") present = false;
                if (change === "account")
                  state.account = Effect.succeed({ ...verified, sessionId: Option.none() });
                if (change === "binding") Redacted.wipeUnsafe(X.binding);
                if (change === "wiped") Redacted.wipeUnsafe(X.receipt);
                if (change === "attempt") state.retiredD = selection.environmentId;
              }),
              () => present,
            );
            assert.deepStrictEqual(calls, []);
            if (change !== "account" && change !== "expired") {
              yield* run(Y, "Y");
              assert.deepStrictEqual(calls, ["Y"]);
            }
          }
        }),
      ),
  );

  it.live("does not consume another document's snapshot when a delayed account read returns", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { X, Y, run, state, calls } = yield* pair;
        const waiting = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<ChatAccountSnapshot>();
        let present = true;
        const pending = yield* Effect.forkChild(
          run(
            X,
            "late",
            Effect.sync(() => {
              state.account = Effect.promise(() => {
                waiting.resolve();
                return resume.promise;
              });
            }),
            () => present,
          ),
        );
        yield* Effect.promise(() => waiting.promise);
        present = false;
        state.account = Effect.succeed(verified);
        resume.resolve({ ...verified, sessionId: Option.none() });
        yield* Fiber.join(pending);
        yield* run(Y, "Y");
        assert.deepStrictEqual(calls, ["Y"]);
      }),
    ),
  );

  it.live("a withdrawn X finishing late does not displace a pending Y read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { X, Y, run, state, calls } = yield* pair;
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const pending = yield* Effect.forkChild(
          run(
            X,
            "old X",
            Effect.promise(() => {
              entered.resolve();
              return resume.promise;
            }),
          ),
        );
        yield* Effect.promise(() => entered.promise);
        retireNativeChatExchange(X.receipt);
        const waiting = Promise.withResolvers<void>();
        const account = Promise.withResolvers<ChatAccountSnapshot>();
        state.account = Effect.promise(() => {
          waiting.resolve();
          return account.promise;
        });
        const y = yield* Effect.forkChild(run(Y, "Y"));
        yield* Effect.promise(() => waiting.promise);
        state.account = Effect.succeed(verified);
        resume.resolve();
        yield* Fiber.join(pending);
        account.resolve(verified);
        yield* Fiber.join(y);
        assert.deepStrictEqual(calls, ["Y"]);
      }),
    ),
  );

  const hold = (
    fixture: Effect.Success<typeof pair>,
    target: NativeChatTarget,
    name: string,
    phase: "first" | "last",
  ) =>
    Effect.gen(function* () {
      const { state, run } = fixture;
      const waiting = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<ChatAccountSnapshot>();
      let prepared = 0;
      const pause = () => {
        state.account = Effect.promise(() => {
          waiting.resolve();
          return resume.promise;
        });
      };
      if (phase === "first") pause();
      const pending = yield* Effect.forkChild(
        run(
          target,
          name,
          Effect.sync(() => {
            prepared++;
            if (phase === "last") pause();
          }),
        ),
      );
      yield* Effect.promise(() => waiting.promise);
      state.account = Effect.succeed(verified);
      return {
        prepared: () => prepared,
        interrupt: Fiber.interrupt(pending),
        finish: (account = verified) => {
          resume.resolve(account);
          return Fiber.join(pending);
        },
      };
    });

  const waits = ["first", "last"] as const;
  const overlaps = waits.flatMap((yPhase) =>
    waits.flatMap((xPhase) =>
      (["withdraw", "both", "cancel"] as const).flatMap((mode) =>
        (mode === "cancel" ? ["interrupt"] : ["Xfirst", "Yfirst"]).map((order) => ({
          yPhase,
          xPhase,
          mode,
          order,
        })),
      ),
    ),
  );
  it.live.each(overlaps)(
    "overlap/$mode/$yPhase/$xPhase/$order",
    ({ mode, yPhase, xPhase, order }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* pair;
          const { X, Y, calls, select, snapshot } = fixture;
          const y = yield* hold(fixture, Y, "Y", yPhase);
          const x = yield* hold(fixture, X, "X", xPhase);
          if (mode === "withdraw") retireNativeChatExchange(X.receipt);
          const finishX = () =>
            Effect.gen(function* () {
              if (mode === "cancel") yield* x.interrupt;
              else assert.strictEqual(yield* x.finish(), mode === "both" ? "applied" : "skipped");
            });
          if (order !== "Yfirst") yield* finishX();
          // Join the original Y even when X is still blocked. No resubmission.
          assert.strictEqual(yield* y.finish(), "applied");
          assert.strictEqual(y.prepared(), 1);
          assert.strictEqual(calls.at(-1), "Y");
          if (order === "Yfirst") yield* finishX();
          assert.strictEqual(x.prepared(), mode === "both" || xPhase === "last" ? 1 : 0);
          assert.deepStrictEqual(
            calls,
            mode !== "both" ? ["Y"] : order === "Yfirst" ? ["Y", "X"] : ["X", "Y"],
          );
          assert.isTrue((yield* select(snapshot.exchanges)).includes(Y.binding));
        }),
      ),
  );
  it.live(
    "rechecks the original account across a complete selection without repeating preparation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* pair;
          const { Y, state, snapshot, select, calls } = fixture;
          const changed = { ...verified, sessionId: Option.some("different") };
          for (const stage of ["original", "fresh", "valid", "collision"]) {
            const y = yield* hold(fixture, Y, stage, "last");
            yield* select(snapshot.exchanges);
            if (stage === "fresh") state.account = Effect.succeed(changed);
            if (stage === "collision")
              snapshot.registered.push(Redacted.value(Y.binding).installationId);
            const result = yield* y.finish(stage === "original" ? changed : verified);
            state.account = Effect.succeed(verified);
            assert.strictEqual(y.prepared(), 1);
            assert.strictEqual(result, stage === "valid" ? "applied" : "skipped");
          }
          assert.deepStrictEqual(calls, ["valid"]);
        }),
      ),
  );

  it.live("a late standalone selection cannot retire the other target after an operation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { X, Y, run, state, calls, select } = yield* pair;
        const waiting = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<ChatAccountSnapshot>();
        state.account = Effect.promise(() => {
          waiting.resolve();
          return resume.promise;
        });
        const late = yield* Effect.forkChild(select([X.receipt]));
        yield* Effect.promise(() => waiting.promise);
        state.account = Effect.succeed(verified);
        assert.strictEqual(yield* run(X, "X"), "applied");
        resume.resolve(verified);
        assert.deepStrictEqual(yield* Fiber.join(late), []);
        assert.strictEqual(yield* run(Y, "Y"), "applied");
        assert.deepStrictEqual(calls, ["X", "Y"]);
      }),
    ),
  );
});

describe("selection of confirmed native Chat bindings", () => {
  it.live("selects only the original exchange and returns only the two IDs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { state, make, select, hidden, checkRequests } = yield* exchangeFixture;
        for (const personal of [false, true]) {
          state.personal = personal;
          const receipt = yield* make();
          checkRequests(personal ? 3 : 0, 3);
          const copy = Redacted.make({ ...Redacted.value(receipt) });
          const selected = yield* select([copy, receipt]);
          assert.strictEqual(selected.length, 1);
          hidden(selected);
          assert.isTrue(
            selected.every((item) => {
              const pair = Redacted.value(item);
              return (
                pair.environmentId === selection.environmentId &&
                pair.installationId === installation &&
                Object.keys(pair).length === 2
              );
            }),
          );
          Redacted.wipeUnsafe(receipt);
          assert.strictEqual((yield* select([receipt, copy])).length, 0);
        }
      }),
    ),
  );

  it.live("retires every collider in either order, retaining the independent target", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { state, make, select } = yield* exchangeFixture;
        for (const conflict of [
          "directory",
          "installation",
          "origin",
          "registration",
          "repeated",
        ]) {
          for (const reverse of [false, true]) {
            state.d = selection.environmentId;
            state.t = installation;
            state.origin = selection.origin;
            const x = yield* make();
            state.d =
              conflict === "directory"
                ? selection.environmentId
                : "55555555-5555-4555-8555-555555555555";
            state.t = conflict === "installation" ? installation : "other";
            state.origin = conflict === "origin" ? selection.origin : "https://" + otherHost;
            const colliders =
              conflict === "registration" ? [x] : [x, conflict === "repeated" ? x : yield* make()];
            state.d = "66666666-6666-4666-8666-666666666666";
            const yId = state.d;
            state.t = yId;
            state.origin = "https://" + thirdHost;
            const y = yield* make();
            const input = [...colliders, y];
            const selected = yield* select(
              reverse ? input.toReversed() : input,
              conflict === "registration" ? [installation] : [],
            );
            assert.strictEqual(selected.length, 1);
            assert.isTrue(
              selected.every(
                (item) =>
                  Redacted.value(item).environmentId === state.d &&
                  Redacted.value(item).installationId === state.t,
              ),
            );
            for (const retired of colliders) {
              const remaining = yield* select([retired, y]);
              assert.isTrue(remaining.length === 1 && remaining[0] === selected[0]);
            }
            state.d = selection.environmentId;
            state.t = installation;
            state.origin = selection.origin;
            const fresh = yield* make();
            assert.strictEqual((yield* select([x, y, fresh])).length, 2);
            const ordered = yield* select([fresh, y]);
            assert.isTrue(
              ordered.length === 2 &&
                ordered.every(
                  (item, index) =>
                    Redacted.value(item).installationId === [installation, yId][index],
                ),
            );
          }
        }
      }),
    ),
  );

  it.live("cannot reintroduce a previously selected receipt missing from a complete read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { make, select } = yield* exchangeFixture;
        const x = yield* make();
        assert.strictEqual((yield* select([x])).length, 1);
        assert.strictEqual((yield* select([])).length, 0);
        assert.strictEqual((yield* select([x])).length, 0);
        assert.strictEqual((yield* select([yield* make()])).length, 1);
      }),
    ),
  );

  it.live(
    "checks the original attempt after the account read and keeps Y across replacement of X",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { state, make, select } = yield* exchangeFixture;
          const x = yield* make();
          state.d = "55555555-5555-4555-8555-555555555555";
          state.t = "other";
          state.origin = "https://" + otherHost;
          const y = yield* make();
          const before = yield* select([x, y]);
          assert.strictEqual(before.length, 2);
          const waiting = Promise.withResolvers<void>();
          const resume = Promise.withResolvers<ChatAccountSnapshot>();
          state.account = Effect.promise(() => {
            waiting.resolve();
            return resume.promise;
          });
          const pending = yield* select([x, y]).pipe(Effect.forkChild);
          yield* Effect.promise(() => waiting.promise);
          state.retiredD = selection.environmentId;
          resume.resolve(verified);
          const remaining = yield* Fiber.join(pending);
          assert.strictEqual(remaining.length, 1);
          assert.isTrue(remaining[0] === before[1]);
          state.account = Effect.succeed(verified);
          state.retiredD = undefined;
          state.d = selection.environmentId;
          state.t = installation;
          state.origin = selection.origin;
          const replacement = yield* make();
          const after = yield* select([replacement, x, y]);
          assert.strictEqual(after.length, 2);
          assert.isTrue(after[0] !== before[0] && after[1] === before[1]);
          assert.strictEqual((yield* select([x])).length, 0);
        }),
      ),
  );

  it.live("discards a late complete read without retiring the replacement", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { state, make, select } = yield* exchangeFixture;
        const old = yield* make();
        const waiting = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<ChatAccountSnapshot>();
        state.account = Effect.promise(() => {
          waiting.resolve();
          return resume.promise;
        });
        const late = yield* select([old]).pipe(Effect.forkChild);
        yield* Effect.promise(() => waiting.promise);
        state.account = Effect.succeed(verified);
        const fresh = yield* make();
        assert.strictEqual((yield* select([fresh])).length, 1);
        resume.resolve(verified);
        assert.strictEqual((yield* Fiber.join(late)).length, 0);
        assert.strictEqual((yield* select([old, fresh])).length, 1);
      }),
    ),
  );

  it.live("requires the same verified sign-in at exchange and on every selection", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { state, make, select, refuse } = yield* exchangeFixture;
        for (const account of [
          { ...verified, status: "unverified", account: Option.none() },
          { status: "signed-out", account: Option.none(), sessionId: Option.none() },
          { ...verified, sessionId: Option.some("another-session") },
          {
            ...verified,
            account: Option.some({ issuer: "https://issuer.example", subject: installation }),
          },
          {
            ...verified,
            account: Option.some({ issuer: "https://another.example", subject: selection.subject }),
          },
        ] satisfies ChatAccountSnapshot[]) {
          const receipt = yield* make();
          state.account = Effect.succeed(account);
          assert.strictEqual((yield* select([receipt])).length, 0);
          state.account = Effect.succeed(verified);
          assert.strictEqual((yield* select([receipt])).length, 0);
        }
        state.account = Effect.succeed({ ...verified, status: "unverified" });
        yield* refuse(0);
        state.account = Effect.succeed(verified);
        state.describe = (response) => {
          state.account = Effect.succeed({ ...verified, status: "signed-out" });
          response.end(JSON.stringify(description));
        };
        yield* refuse(3);
      }),
    ),
  );

  it.live("never resets token, lease or shorter predecessor deadlines on selection", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { state, make, select } = yield* exchangeFixture;
        for (const end of [80_000, 230_000, 240_000]) {
          state.now = FIXED_NOW_MS;
          state.previous =
            end === 80_000
              ? { installationId: installation, sessionExpiresAtMs: FIXED_NOW_MS + end }
              : null;
          state.seconds = end === 240_000 ? 300 : 230;
          const receipt = yield* make();
          state.now += end - 1;
          assert.strictEqual((yield* select([receipt])).length, 1);
          state.account = Effect.sync(() => {
            state.now++;
            return verified;
          });
          assert.strictEqual((yield* select([receipt])).length, 0);
          state.account = Effect.succeed(verified);
          state.now--;
          assert.strictEqual((yield* select([receipt])).length, 0);
        }
      }),
    ),
  );

  it.live("retires results on cancellation, replacement, wipe, destruction or clock rollback", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const action of ["cancel", "replace", "wipe", "destroy", "rollback"]) {
          const { state, make, select, attempt } = yield* exchangeFixture;
          const receipt = yield* make();
          state.now++;
          assert.strictEqual((yield* select([receipt])).length, 1);
          if (action === "cancel") state.active = false;
          if (action === "replace") state.replace = true;
          if (action === "wipe") Redacted.wipeUnsafe(attempt.pairingToken);
          if (action === "destroy") attempt.key.destroy();
          if (action === "rollback") state.now--;
          assert.strictEqual((yield* select([receipt])).length, 0);
          state.active = true;
          state.replace = false;
          state.now++;
          assert.strictEqual((yield* select([receipt])).length, 0);
        }
      }),
    ),
  );
});

describe("isolated native v1 exchange", () => {
  it.live(
    "verifies the three signed hops with equal or distinct directory and installation IDs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { make, state, checkRequests, hidden, proxy } = yield* exchangeFixture;
          for (const [index, t] of [installation, selection.environmentId].entries()) {
            state.t = t;
            const result = yield* make();
            checkRequests(index * 3, 3);
            hidden(result);
            assert.isTrue(Redacted.isRedacted(result));
            const matched = Redacted.value(result);
            assert.isTrue(
              matched.installationId === t &&
                matched.host.environmentId === selection.environmentId,
            );
            assert.strictEqual(matched.validUntilMs, FIXED_NOW_MS + 230_000);
            assert.isFalse(
              "accessToken" in matched || "credential" in matched || "rawHeaders" in matched,
            );
          }
          assert.strictEqual(proxy.connectTargets.length, 6);
        }),
      ),
  );

  it.live("rejects a second confirmation beyond the HTTP parser's default header count", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { state, refuse } = yield* exchangeFixture;
        state.exchange = (response, value) => {
          // Send the fields in wire order without the server grouping repeated names.
          const payload = JSON.stringify(grant);
          response.socket?.end(
            [
              "HTTP/1.1 200 OK",
              "Content-Type: application/json",
              "Content-Length: " + Buffer.byteLength(payload),
              confirmationHeader + ": " + value,
              "x:a\r\n".repeat(2010) + confirmationHeader.toLowerCase() + ": " + value,
              "",
              payload,
            ].join("\r\n"),
          );
        };
        yield* refuse(2);
      }),
    ),
  );

  it.live(
    "a correlated personal exchange preserves explicit null without authorizing recovery",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { state, make, checkRequests, hidden } = yield* exchangeFixture;
          state.personal = true;
          const result = yield* make();
          hidden(result);
          checkRequests(0, 3);
          const value = Redacted.value(result);
          assert.isTrue(
            value.authorization.organization === null &&
              value.authorization.authorization_duration === null,
          );
          assert.strictEqual(
            value.authorization.authorization_duration_continuity,
            "unverified_legacy_personal",
          );
          assert.deepStrictEqual(Object.keys(value).sort(), [
            "authorization",
            "host",
            "installationId",
            "validUntilMs",
          ]);
        }),
      ),
  );

  it.live("drops a stale result even when a new attempt takes over at the last send check", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const hop of [2, 3]) {
          const { state, proxy, refuse } = yield* exchangeFixture;
          state.onCheck = () => {
            if (proxy.connectTargets.length === hop) state.replace = true;
          };
          yield* refuse(hop - 1);
          assert.strictEqual(proxy.connectTargets.length, hop);
        }
      }),
    ),
  );

  it.live("does not redeem a noncanonical pairing code or run the same attempt twice", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { upstream, make, checkRequests, refuse } = yield* exchangeFixture;
        const run = make();
        yield* run;
        yield* Effect.flip(run);
        checkRequests(0, 3);
        upstream.settings.pairingReply = (proof, response) =>
          response.end(
            JSON.stringify({
              ...answerFor(proof),
              credential: code.toLowerCase(),
            }),
          );
        yield* refuse(1);
      }),
    ),
  );

  it.live("drops the socket on interruption during redemption or discovery", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const hop of [2, 3]) {
          const { state, make, checkRequests } = yield* exchangeFixture;
          const arrived = Promise.withResolvers<void>();
          const closed = Promise.withResolvers<void>();
          const hold = (response: NodeHttp.ServerResponse) => {
            response.once("close", () => closed.resolve());
            arrived.resolve();
          };
          if (hop === 2) state.exchange = hold;
          else state.describe = hold;
          const pending = yield* make().pipe(Effect.forkChild);
          yield* Effect.promise(() => arrived.promise);
          yield* Fiber.interrupt(pending);
          yield* Effect.promise(() => closed.promise);
          checkRequests(0, hop);
        }
      }),
    ),
  );

  it.live("never exposes a confirmation through general authenticated HTTP", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { options, attempt, upstream } = yield* pairingFixture;
        upstream.settings.exchangeReply = (_, response) => {
          response.setHeader(confirmationHeader, "v2." + digest("private"));
          response.end("{}");
        };
        const response = yield* makeTransport(options).requestAuthenticatedHttp(
          TARGET,
          Redacted.make(grant.access_token),
          attempt.key,
          { method: "GET", pathWithQuery: descriptorPath },
        );
        assert.isFalse(
          Object.keys(response.headers).some(
            (k) => k.toLowerCase() === confirmationHeader.toLowerCase(),
          ),
        );
        assert.isFalse(JSON.stringify(response).includes(digest("private")));
      }),
    ),
  );

  it.live("stops before discovery on missing, folded, repeated or malformed confirmations", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { state, refuse } = yield* exchangeFixture;
        for (const kind of [
          "absent",
          "duplicate",
          "case",
          "joined",
          "v1",
          "padding",
          "short",
          "noncanonical",
        ]) {
          state.exchange = (response, value) => {
            const names = [
              confirmationHeader,
              kind === "case" ? confirmationHeader.toLowerCase() : confirmationHeader,
            ];
            if (kind === "case" || kind === "duplicate") {
              response.writeHead(200, [names[0] ?? "", value, names[1] ?? "", value]);
            } else if (kind !== "absent") {
              response.setHeader(
                confirmationHeader,
                kind === "joined"
                  ? value + ", " + value
                  : kind === "v1"
                    ? value.replace("v2.", "v1.")
                    : kind === "padding"
                      ? value + "="
                      : kind === "short"
                        ? value.slice(0, -1)
                        : value.slice(0, -1) + "B",
              );
            }
            response.end(JSON.stringify(grant));
          };
          yield* refuse(2);
        }
      }),
    ),
  );

  it.live("rejects malformed, ambiguous or incomplete grants without using their token", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { state, refuse } = yield* exchangeFixture;
        for (const body of [
          ...[
            { access_token: "" },
            { access_token: "other token" },
            { token_type: "Bearer" },
            { issued_token_type: "other" },
            { expires_in: 0 },
            { expires_in: 0.5 },
            { expires_in: 3601 },
            { expires_in: "230" },
            { scope: "" },
            { scope: "one one" },
            { scope: "one  two" },
            { scope: undefined },
            { extra: 1 },
          ].map((patch) => JSON.stringify({ ...grant, ...patch })),
          JSON.stringify(grant).replace("{", '{"expires_in":2,'),
          Buffer.concat([
            Buffer.from(JSON.stringify(grant).split(grant.scope)[0] ?? ""),
            Buffer.from([255]),
            Buffer.from('"}'),
          ]),
        ]) {
          state.exchange = (response, value) => {
            response.setHeader(confirmationHeader, value);
            response.end(body);
          };
          yield* refuse(2);
        }
      }),
    ),
  );

  it.live(
    "checks all 17 confirmation inputs, including the original nonce, across equivalent attempts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { state, make, refuse } = yield* exchangeFixture;
          for (let i = 0; i < 17; i++) {
            state.changeField = i;
            yield* refuse(3);
          }
          state.changeField = -1;
          let first = "";
          state.exchange = (response, value) => {
            first ||= value;
            response.setHeader(confirmationHeader, first);
            response.end(JSON.stringify(grant));
          };
          yield* make();
          yield* refuse(3);
        }),
      ),
  );

  it.live(
    "uses only the actual top-level installation and rejects invalid encoding or duplicate members at any depth",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { state, refuse } = yield* exchangeFixture;
          const body = JSON.stringify(description);
          for (const answer of [
            ...[
              { environmentId: selection.environmentId },
              { environmentId: undefined },
              { environmentId: installation + " " },
              { environmentId: null },
              { platform: null },
              { capabilities: [] },
              { serverVersion: "" },
              { label: undefined },
            ].map((patch) => JSON.stringify({ ...description, ...patch })),
            body.replace("{", '{"environment\\u0049d":"other",'),
            body.replace('"future":[', '"future":false,"future":['),
            Buffer.concat([
              Buffer.from('{"extra":"'),
              Buffer.from([255]),
              Buffer.from('",' + body.slice(1)),
            ]),
          ]) {
            state.describe = (response) => response.end(answer);
            yield* refuse(3);
          }
          state.describe = undefined;
          state.previous = {
            installationId: selection.environmentId,
            sessionExpiresAtMs: FIXED_NOW_MS + 100_000,
          };
          yield* refuse(3);
        }),
      ),
  );

  it.live(
    "distinguishes timely code use from delivery and keeps the original E, L and previous S",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { state, make, refuse, checkRequests } = yield* exchangeFixture;
          state.exchange = (response, value) => {
            state.now = FIXED_NOW_MS + 60_123;
            response.setHeader(confirmationHeader, value);
            response.end(JSON.stringify({ ...grant, expires_in: state.seconds }));
          };
          state.previous = {
            installationId: installation,
            sessionExpiresAtMs: FIXED_NOW_MS + 80_000,
          };
          const result = Redacted.value(yield* make());
          checkRequests(0, 3);
          assert.strictEqual(result.validUntilMs, FIXED_NOW_MS + 80_000);
          for (const [seconds, end] of [
            [230, 230_000],
            [300, 240_000],
            [230, 80_000],
          ] as const) {
            state.now = FIXED_NOW_MS;
            state.previous =
              end === 80_000
                ? { installationId: installation, sessionExpiresAtMs: FIXED_NOW_MS + end }
                : null;
            state.seconds = seconds;
            state.describe = (response) => {
              state.now = FIXED_NOW_MS + end;
              response.end(JSON.stringify(description));
            };
            yield* refuse(3);
          }
          state.now = FIXED_NOW_MS;
          state.seconds = 60;
          yield* refuse(2);
          state.previous = { installationId: installation, sessionExpiresAtMs: FIXED_NOW_MS };
          yield* refuse(0);
        }),
      ),
  );

  it.live("rejects expiry at the actual send boundary, even after CONNECT succeeds", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const [hop, end] of [
          [1, 10_000],
          [2, 60_123],
          [3, 230_000],
        ] as const) {
          const { state, proxy, refuse } = yield* exchangeFixture;
          if (hop === 1)
            state.previous = {
              installationId: installation,
              sessionExpiresAtMs: FIXED_NOW_MS + end,
            };
          state.onCheck = () => {
            if (proxy.connectTargets.length === hop) state.now = FIXED_NOW_MS + end;
          };
          yield* refuse(hop - 1);
          assert.strictEqual(proxy.connectTargets.length, hop);
        }
      }),
    ),
  );

  it.live("never falls back or retries after an HTTP refusal or redirect", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { upstream, refuse } = yield* exchangeFixture;
        for (const [i, path] of [PAIRING_PATH, TOKEN_EXCHANGE_PATH, descriptorPath].entries()) {
          for (const status of [201, 302, 401, 403, 409, 503]) {
            upstream.settings.statusByPath[path] = status;
            upstream.settings.errorCodeByPath[path] = "synthetic_error";
            yield* refuse(i + 1);
          }
          delete upstream.settings.statusByPath[path];
        }
      }),
    ),
  );

  it.live("drops replaced, cancelled, wiped or destroyed attempts at either response", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const n of [2, 3])
          for (const action of ["replace", "cancel", "wipe", "destroy"]) {
            const { state, attempt, refuse } = yield* exchangeFixture;
            const invalidate = () => {
              if (action === "replace") state.replace = true;
              if (action === "cancel") state.active = false;
              if (action === "wipe") Redacted.wipeUnsafe(attempt.pairingToken);
              if (action === "destroy") attempt.key.destroy();
            };
            if (n === 2)
              state.exchange = (response, value) => {
                invalidate();
                response.setHeader(confirmationHeader, value);
                response.end(JSON.stringify(grant));
              };
            else
              state.describe = (response) => {
                invalidate();
                response.end(JSON.stringify(description));
              };
            yield* refuse(n);
          }
      }),
    ),
  );
});

describe("NativeChatTransport", () => {
  it.live(
    "routes all four hops and revocation through helpers/tailnet CONNECT with merged wire format, DPoP ES256, zero cookies, zero Origin, and URL redaction",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const upstream = yield* startUpstreamTlsServer([CHAT_HOST]);
          const proxy = yield* startConnectProxy({
            username: "tailnet-user",
            password: "per-start-secret-password",
            upstreamPort: upstream.port,
            allowedHosts: new Set([CHAT_HOST]),
          });
          const transportLayer = Layer.succeed(
            NativeChatTransport,
            makeTransport({
              proxyFor: (host) => proxyForHost(TAILNETS, proxy.endpoint, host),
              tlsCa: upstream.ca,
              nowMs: Effect.succeed(FIXED_NOW_MS),
            }),
          );

          yield* Effect.gen(function* () {
            const transport = yield* NativeChatTransport;
            const dpopKey: DpopKeyPair = yield* generateDpopKeyPair();
            const exported = yield* dpopKey.exportPrivateJwk();
            assert.isTrue(Option.isSome(decodePersistedJwk(exported)));
            const reimported: DpopKeyPair = yield* importDpopKeyPair(exported);
            assert.strictEqual(reimported.thumbprint, dpopKey.thumbprint);

            // Hop 1: POST /.lazurio/native/chat/pairing on chatOrigin (gateway v1 DPoP binding)
            const pairing: PairingCredential = yield* transport.pair(
              TARGET,
              Redacted.make("pairing-token-secret-42", { label: "pairingToken" }),
              reimported,
            );
            assert.strictEqual(pairing.environmentId, TARGET.environmentId);
            assert.strictEqual(pairing.chatOrigin, TARGET.chatOrigin);
            assert.strictEqual(Redacted.value(pairing.credential), "bootstrap-one-time-secret-01");
            assert.strictEqual(pairing.sessionExpiresAtMs, FIXED_NOW_MS + MAX_CHAT_SESSION_TTL_MS);

            // Hop 2: POST /oauth/token form-urlencoded bootstrap -> DPoP access token
            const clientMetadata: ClientExchangeMetadata = {
              label: "Lazurio App",
              deviceType: "desktop",
              os: "linux",
            };
            const grant: DpopAccessGrant = yield* transport.exchangeBootstrap(
              TARGET,
              pairing,
              reimported,
              clientMetadata,
            );
            assert.strictEqual(Redacted.value(grant.accessToken), "dpop-access-secret-1");
            assert.strictEqual(grant.accessTokenExpiresAtMs, FIXED_NOW_MS + 240_000);
            assert.strictEqual(grant.scope, "orchestration:read orchestration:operate");

            // Hop 3: POST /api/auth/websocket-ticket/rpc with DPoP proof (ath=sha256(accessToken))
            const ticket: WebSocketTicket = yield* transport.issueWebSocketTicket(
              TARGET,
              grant.accessToken,
              reimported,
            );
            assert.strictEqual(Redacted.value(ticket.ticket), upstream.settings.wsTicketValue);

            // Hop 4: GET /ws?wsTicket=...&dpop=... over CONNECT+TLS tunnel
            const ws: NativeChatWebSocket = yield* transport.connectWebSocket(
              TARGET,
              ticket,
              reimported,
            );
            assert.strictEqual(ws.redactedUrl, `wss://${CHAT_HOST}${WS_PATH}`);
            assert.notInclude(ws.redactedUrl, upstream.settings.wsTicketValue);
            assert.notInclude(ws.redactedUrl, "dpop=");

            const firstMessageFiber = yield* Stream.runHead(ws.messages).pipe(Effect.forkChild);
            yield* ws.send('{"type":"ping"}');
            const firstMessage = yield* Fiber.join(firstMessageFiber);
            assert.isTrue(Option.isSome(firstMessage));
            if (Option.isSome(firstMessage)) {
              assert.strictEqual(firstMessage.value, 'ack:{"type":"ping"}');
            }
            yield* ws.close(1000, "client goodbye");
            const closeInfo: NativeChatWebSocketClose = yield* ws.awaitClose;
            assert.strictEqual(closeInfo.code, 1000);
            assert.strictEqual(closeInfo.reason, "client goodbye");
            const clientCloseWire = yield* Queue.take(upstream.wsClientCloseFrames);
            assert.strictEqual(clientCloseWire.code, 1000);
            assert.strictEqual(clientCloseWire.reason, "client goodbye");

            // List threads: GET /api/orchestration/shell?omitIdleSubagents=1 with DPoP + protocol version 2
            // Keeps user forks (relationshipToParent: "fork"), excludes subagents/side-chats/workflow steps,
            // and never passes omitOlderSettled=1 so older settled conversations stay selectable.
            const listedThreads = yield* transport.listThreads(
              TARGET,
              grant.accessToken,
              reimported,
            );
            assert.deepStrictEqual(listedThreads, {
              threads: [
                {
                  threadId: "thread-newest",
                  title: "Plánování kvartálu",
                  updatedAt: "2026-12-09T11:00:00Z",
                },
                {
                  threadId: "thread-fork",
                  title: "Větev návrhu",
                  updatedAt: "2026-12-09T10:30:00Z",
                },
                {
                  threadId: "thread-older",
                  title: "Starší vlákno",
                  updatedAt: "2026-12-09T09:00:00Z",
                },
                {
                  threadId: "thread-unsafe-title",
                  title: "",
                  updatedAt: "2026-12-09T08:00:00Z",
                },
              ],
            });
            const threadsReq = upstream.requests.find((req) =>
              req.url.startsWith(SHELL_SNAPSHOT_PATH),
            );
            assert.strictEqual(threadsReq?.method, "GET");
            assert.strictEqual(threadsReq?.url, `${SHELL_SNAPSHOT_PATH}?omitIdleSubagents=1`);
            assert.strictEqual(threadsReq?.authorization, "DPoP dpop-access-secret-1");
            assert.strictEqual(threadsReq?.orchestrationProtocol, ORCHESTRATION_PROTOCOL_VERSION);
            const threadsDpop = decodeJwtParts(threadsReq?.dpop ?? "");
            assert.strictEqual(threadsDpop.payload["htm"], "GET");
            assert.strictEqual(
              threadsDpop.payload["htu"],
              `${TARGET.chatOrigin}${SHELL_SNAPSHOT_PATH}`,
            );

            // Older settled threads and >100 threads are all returned without silent truncation.
            upstream.settings.overrideShellBody = JSON.stringify({
              schemaVersion: 1,
              snapshotSequence: 8,
              threads: Array.from({ length: 125 }, (_, i) => ({
                id: `thread-${i + 1}`,
                title: `Conversation ${i + 1}`,
                archivedAt: null,
                deletedAt: null,
                settledOverride: i < 100 ? "settled" : null,
                settledAt: i < 100 ? "2026-01-01T00:00:00Z" : null,
                updatedAt: `2026-01-01T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00Z`,
                lineage: { parentThreadId: null, relationshipToParent: null },
              })),
              archivedThreads: [],
              projects: [],
            });
            const manyThreads = yield* transport.listThreads(TARGET, grant.accessToken, reimported);
            assert.strictEqual(manyThreads.threads.length, 125);
            assert.deepStrictEqual(manyThreads.threads[0], {
              threadId: "thread-125",
              title: "Conversation 125",
              updatedAt: "2026-01-01T02:04:00Z",
            });
            assert.deepStrictEqual(manyThreads.threads[124], {
              threadId: "thread-1",
              title: "Conversation 1",
              updatedAt: "2026-01-01T00:00:00Z",
              settledAt: "2026-01-01T00:00:00Z",
            });

            // When a valid full snapshot exceeds the 4 MiB cap, listThreads automatically falls
            // back to ?omitIdleSubagents=1&omitOlderSettled=1 with a fresh DPoP proof jti,
            // returning active/recent threads AND olderSettled cursor metadata for WS paging.
            const oversizedValidShell = `{"threads":[{"id":"t","title":"${"x".repeat(4 * 1024 * 1024 + 64)}"}]}`;
            upstream.settings.overrideShellBody = oversizedValidShell;
            upstream.settings.overrideCompactShellBody = JSON.stringify({
              schemaVersion: 1,
              snapshotSequence: 9,
              threads: [
                {
                  id: "thread-active-recent",
                  title: "Active recent conversation",
                  archivedAt: null,
                  deletedAt: null,
                  updatedAt: "2026-12-09T12:00:00Z",
                  lineage: { parentThreadId: null, relationshipToParent: null },
                },
                {
                  id: "thread-recent-fork",
                  title: "Recent fork",
                  archivedAt: null,
                  deletedAt: null,
                  updatedAt: "2026-12-09T11:55:00Z",
                  lineage: {
                    parentThreadId: "thread-active-recent",
                    relationshipToParent: "fork",
                  },
                },
              ],
              olderSettled: {
                before: "2026-11-30T00:00:00Z",
                asOfSequence: 9,
                counts: [
                  { projectId: "p1", count: 30 },
                  { projectId: "p2", count: 12 },
                ],
              },
              archivedThreads: [],
              projects: [],
            });
            const reqCountBeforeFallback = upstream.requests.length;
            const recoveredThreads = yield* transport.listThreads(
              TARGET,
              grant.accessToken,
              reimported,
            );
            assert.deepStrictEqual(recoveredThreads, {
              threads: [
                {
                  threadId: "thread-active-recent",
                  title: "Active recent conversation",
                  updatedAt: "2026-12-09T12:00:00Z",
                },
                {
                  threadId: "thread-recent-fork",
                  title: "Recent fork",
                  updatedAt: "2026-12-09T11:55:00Z",
                },
              ],
              olderSettled: {
                before: "2026-11-30T00:00:00Z",
                count: 42,
              },
            });
            const fallbackReqs = upstream.requests.slice(reqCountBeforeFallback);
            assert.strictEqual(fallbackReqs.length, 2);
            assert.strictEqual(fallbackReqs[0]?.url, `${SHELL_SNAPSHOT_PATH}?omitIdleSubagents=1`);
            assert.strictEqual(
              fallbackReqs[1]?.url,
              `${SHELL_SNAPSHOT_PATH}?omitIdleSubagents=1&omitOlderSettled=1`,
            );
            const fallbackPrimaryDpop = decodeJwtParts(fallbackReqs[0]?.dpop ?? "");
            const fallbackCompactDpop = decodeJwtParts(fallbackReqs[1]?.dpop ?? "");
            assert.notStrictEqual(
              fallbackPrimaryDpop.payload["jti"],
              fallbackCompactDpop.payload["jti"],
            );
            assert.strictEqual(
              fallbackCompactDpop.payload["htu"],
              `${TARGET.chatOrigin}${SHELL_SNAPSHOT_PATH}`,
            );

            // If even the bounded compact snapshot exceeds 4 MiB, listThreads keeps the 4 MiB cap
            // intact and returns snapshotTruncated=true so NativeChatSession seeds bounded WS RPC
            // older-settled paging without raising the HTTP cap.
            upstream.settings.overrideCompactShellBody = undefined;
            const truncatedResult = yield* transport.listThreads(
              TARGET,
              grant.accessToken,
              reimported,
            );
            assert.deepStrictEqual(truncatedResult, {
              threads: [],
              snapshotTruncated: true,
            });
            upstream.settings.overrideShellBody = undefined;

            // Verify Schema-validated WS RPC encoders and decoders for bounded older-settled paging
            // (including monotonic cursor progression & auth error classification).
            const olderReq = encodeOlderSettledThreadsRpcRequest(
              "older-1",
              { settledAt: "2026-11-30T00:00:00Z", threadId: "thread-prev" },
              50,
            );
            assert.isTrue(Option.isSome(olderReq));
            if (Option.isSome(olderReq)) {
              const decodedReq = JSON.parse(olderReq.value) as Record<string, unknown>;
              assert.strictEqual(decodedReq["_tag"], "Request");
              assert.strictEqual(decodedReq["id"], "older-1");
              assert.strictEqual(decodedReq["tag"], WS_RPC_GET_OLDER_SETTLED_THREADS);
            }
            // Count-only read (`limit: 0`) per real T3 contract.
            const olderCountReq = encodeOlderSettledThreadsRpcRequest(
              "older-count-1",
              { settledAt: "2026-11-20T09:00:00Z", threadId: "thread-50" },
              0,
            );
            assert.isTrue(Option.isSome(olderCountReq));
            if (Option.isSome(olderCountReq)) {
              const decodedReq = JSON.parse(olderCountReq.value) as {
                readonly payload?: { readonly limit?: number };
              };
              assert.strictEqual(decodedReq.payload?.limit, 0);
            }

            // Real T3 server returns `counts: []` for `limit > 0` pages; full 50-row page keeps cursor
            // and marks `needsCountRead: true`, while a partial page (< 50) stops without a count read.
            const fullServerPageThreads = Array.from({ length: WS_RPC_PAGE_LIMIT }, (_, idx) => ({
              id: `thread-s-${String(idx + 1).padStart(2, "0")}`,
              title: `Settled ${idx + 1}`,
              archivedAt: null,
              deletedAt: null,
              updatedAt: "2026-11-20T09:00:00Z",
              settledAt: "2026-11-20T09:00:00Z",
              lineage: { parentThreadId: null, relationshipToParent: null },
            }));
            const serverShapedFullPage = parseOlderSettledThreadsPage({
              snapshotSequence: 12,
              threads: fullServerPageThreads,
              counts: [],
            });
            assert.isTrue(Option.isSome(serverShapedFullPage));
            if (Option.isSome(serverShapedFullPage)) {
              assert.strictEqual(serverShapedFullPage.value.threads.length, WS_RPC_PAGE_LIMIT);
              assert.isTrue(serverShapedFullPage.value.needsCountRead);
              assert.isUndefined(serverShapedFullPage.value.remainingCount);
              assert.deepStrictEqual(serverShapedFullPage.value.nextCursor, {
                settledAt: "2026-11-20T09:00:00Z",
                threadId: "thread-s-50",
              });
            }
            const serverShapedPartialPage = parseOlderSettledThreadsPage({
              snapshotSequence: 13,
              threads: fullServerPageThreads.slice(0, 12),
              counts: [],
            });
            assert.isTrue(Option.isSome(serverShapedPartialPage));
            if (Option.isSome(serverShapedPartialPage)) {
              assert.strictEqual(serverShapedPartialPage.value.threads.length, 12);
              assert.isFalse(serverShapedPartialPage.value.needsCountRead);
              assert.isUndefined(serverShapedPartialPage.value.nextCursor);
            }
            const parsedCount = parseOlderSettledThreadsCount({
              snapshotSequence: 14,
              threads: [],
              counts: [
                { projectId: "p1", count: 14 },
                { projectId: "p2", count: 6 },
              ],
            });
            assert.deepStrictEqual(parsedCount, Option.some(20));
            assert.deepStrictEqual(
              parseOlderSettledThreadsCount({ snapshotSequence: 15, threads: [], counts: [] }),
              Option.some(0),
            );

            const exitFrames = decodeWsRpcExitFrames(
              JSON.stringify([
                {
                  _tag: "Exit",
                  requestId: "older-1",
                  exit: {
                    _tag: "Success",
                    value: {
                      snapshotSequence: 10,
                      threads: [
                        {
                          id: "thread-old-1",
                          title: "Omitted settled thread",
                          archivedAt: null,
                          deletedAt: null,
                          updatedAt: "2026-11-20T09:00:00Z",
                          settledAt: "2026-11-20T09:00:00Z",
                          lineage: { parentThreadId: null, relationshipToParent: null },
                        },
                        {
                          id: "thread-old-archived",
                          title: "Archived tail",
                          archivedAt: "2026-11-19T08:00:00Z",
                          deletedAt: null,
                          updatedAt: "2026-11-19T08:00:00Z",
                          settledAt: "2026-11-19T08:00:00Z",
                        },
                      ],
                      counts: [{ projectId: "p1", count: 5 }],
                    },
                  },
                },
                {
                  _tag: "Exit",
                  requestId: "auth-fail",
                  exit: {
                    _tag: "Failure",
                    cause: [{ _tag: "Fail", error: { _tag: "EnvironmentAuthorizationError" } }],
                  },
                },
              ]),
            );
            assert.strictEqual(exitFrames.length, 2);
            if (exitFrames[0]?.outcome._tag === "Success") {
              const page = parseOlderSettledThreadsPage(exitFrames[0].outcome.value);
              assert.isTrue(Option.isSome(page));
              if (Option.isSome(page)) {
                assert.deepStrictEqual(page.value.threads, [
                  {
                    threadId: "thread-old-1",
                    title: "Omitted settled thread",
                    updatedAt: "2026-11-20T09:00:00Z",
                    settledAt: "2026-11-20T09:00:00Z",
                  },
                ]);
                assert.strictEqual(page.value.remainingCount, 5);
                assert.isFalse(page.value.needsCountRead);
                // Cursor advances past the archived tail entry so paging never stalls.
                assert.deepStrictEqual(page.value.nextCursor, {
                  settledAt: "2026-11-19T08:00:00Z",
                  threadId: "thread-old-archived",
                });
              }
            }
            assert.deepStrictEqual(exitFrames[1], {
              requestId: "auth-fail",
              outcome: { _tag: "Failure", authStatus: 403 },
            });

            // Revocation: POST /api/auth/clients/revoke
            const revoked = yield* transport.revokeClientSession(
              TARGET,
              "superseded-session-1",
              reimported,
              grant.accessToken,
            );
            assert.isTrue(revoked);

            // 404 on revoke returns false cleanly
            upstream.settings.statusByPath[CLIENT_REVOKE_PATH] = 404;
            const revokedMissing = yield* transport.revokeClientSession(
              TARGET,
              "already-gone",
              reimported,
              grant.accessToken,
            );
            assert.isFalse(revokedMissing);

            // Destroying key wipes material and refuses further signing
            reimported.destroy();
            assert.isTrue(reimported.isDestroyed());
            const afterDestroy = yield* Effect.flip(
              reimported.signProof({ method: "POST", url: TARGET.chatOrigin, nowMs: FIXED_NOW_MS }),
            );
            assert.strictEqual(afterDestroy.reason, "key-destroyed");
            dpopKey.destroy();

            // Verify every hop went strictly through CONNECT proxy with zero cookies, zero Origin,
            // zero Lazurio-Native-Lease, zero Lazurio-Gateway-DPoP, and a fresh DPoP proof.
            assert.strictEqual(proxy.connectTargets.length, 12);
            assert.isTrue(proxy.connectTargets.every((target) => target === `${CHAT_HOST}:443`));
            for (const req of upstream.requests) {
              assert.isTrue(req.duration === undefined);
              assert.isUndefined(req.cookie, `unexpected Cookie on ${req.url}`);
              assert.isUndefined(req.origin, `unexpected Origin on ${req.url}`);
              assert.isUndefined(req.nativeLease, `unexpected Lazurio-Native-Lease on ${req.url}`);
              assert.isUndefined(req.gatewayDpop, `unexpected Lazurio-Gateway-DPoP on ${req.url}`);
              assert.isDefined(req.dpop, `missing DPoP on ${req.url}`);
            }

            // Verify Hop 1 pairing request carries DPoP proof signed by the same key with ath=sha256(pairingToken)
            const pairReq = upstream.requests[0];
            assert.strictEqual(pairReq?.method, "POST");
            assert.strictEqual(pairReq?.url, PAIRING_PATH);
            assert.strictEqual(pairReq?.authorization, "Bearer pairing-token-secret-42");
            const pairDpop = decodeJwtParts(pairReq?.dpop ?? "");
            assert.strictEqual(pairDpop.header["typ"], "dpop+jwt");
            assert.strictEqual(pairDpop.header["alg"], "ES256");
            assert.strictEqual(pairDpop.payload["htm"], "POST");
            assert.strictEqual(pairDpop.payload["htu"], `${TARGET.chatOrigin}${PAIRING_PATH}`);
            const expectedPairingAth = NodeCrypto.createHash("sha256")
              .update("pairing-token-secret-42")
              .digest("base64url");
            assert.strictEqual(pairDpop.payload["ath"], expectedPairingAth);

            // Verify Hop 2 form-urlencoded OAuth token exchange + same-key ES256 DPoP proof + lease
            const tokenReq = upstream.requests[1];
            assert.strictEqual(tokenReq?.method, "POST");
            assert.strictEqual(tokenReq?.url, TOKEN_EXCHANGE_PATH);
            assert.strictEqual(tokenReq?.contentType, "application/x-www-form-urlencoded");
            const form = new URLSearchParams(tokenReq?.body ?? "");
            assert.strictEqual(form.get("grant_type"), TOKEN_EXCHANGE_GRANT_TYPE);
            assert.strictEqual(form.get("subject_token"), "bootstrap-one-time-secret-01");
            assert.strictEqual(form.get("subject_token_type"), BOOTSTRAP_TOKEN_TYPE);
            assert.strictEqual(form.get("requested_token_type"), ACCESS_TOKEN_TYPE);
            assert.strictEqual(form.get("client_label"), "Lazurio App");
            assert.strictEqual(form.get("client_device_type"), "desktop");
            assert.strictEqual(form.get("client_os"), "linux");
            const tokenDpop = decodeJwtParts(tokenReq?.dpop ?? "");
            assert.strictEqual(tokenDpop.header["typ"], "dpop+jwt");
            assert.strictEqual(tokenDpop.header["alg"], "ES256");
            assert.deepStrictEqual(tokenDpop.header["jwk"], pairDpop.header["jwk"]);
            assert.strictEqual(tokenDpop.payload["htm"], "POST");
            assert.strictEqual(
              tokenDpop.payload["htu"],
              `${TARGET.chatOrigin}${TOKEN_EXCHANGE_PATH}`,
            );
            assert.isUndefined(tokenDpop.payload["ath"]);

            // Verify Hop 3 WS ticket RPC carries ath=sha256(accessToken)
            const ticketReq = upstream.requests[2];
            assert.strictEqual(ticketReq?.authorization, "DPoP dpop-access-secret-1");
            const expectedAccessAth = NodeCrypto.createHash("sha256")
              .update("dpop-access-secret-1")
              .digest("base64url");
            assert.strictEqual(
              decodeJwtParts(ticketReq?.dpop ?? "").payload["ath"],
              expectedAccessAth,
            );

            // Verify Hop 4 WS upgrade query + DPoP header both carry ath=sha256(wsTicket)
            const wsUrl = new URL(`https://${CHAT_HOST}${upstream.wsUpgradeUrls[0] ?? ""}`);
            assert.strictEqual(wsUrl.pathname, WS_PATH);
            assert.strictEqual(
              wsUrl.searchParams.get("orchestrationProtocol"),
              ORCHESTRATION_PROTOCOL_VERSION,
            );
            assert.strictEqual(wsUrl.searchParams.get("wsTicket"), upstream.settings.wsTicketValue);
            const wsDpopParam = wsUrl.searchParams.get("dpop") ?? "";
            const expectedTicketAth = NodeCrypto.createHash("sha256")
              .update(upstream.settings.wsTicketValue)
              .digest("base64url");
            const wsDpop = decodeJwtParts(wsDpopParam);
            assert.strictEqual(wsDpop.payload["htm"], "GET");
            assert.strictEqual(wsDpop.payload["htu"], `${TARGET.chatOrigin}${WS_PATH}`);
            assert.strictEqual(wsDpop.payload["ath"], expectedTicketAth);
            const wsUpgradeReq = upstream.requests[3];
            assert.strictEqual(wsUpgradeReq?.dpop, wsDpopParam);
            assert.strictEqual(
              decodeJwtParts(wsUpgradeReq?.dpop ?? "").payload["ath"],
              expectedTicketAth,
            );

            // Verify shell snapshot and client revoke routes carry ath=sha256(accessToken)
            const shellReq = upstream.requests.find((req) =>
              req.url.startsWith(SHELL_SNAPSHOT_PATH),
            );
            assert.isDefined(shellReq);
            assert.strictEqual(
              decodeJwtParts(shellReq?.dpop ?? "").payload["ath"],
              expectedAccessAth,
            );
            const revokeReq = upstream.requests.find((req) => req.url === CLIENT_REVOKE_PATH);
            assert.isDefined(revokeReq);
            assert.strictEqual(
              decodeJwtParts(revokeReq?.dpop ?? "").payload["ath"],
              expectedAccessAth,
            );
          }).pipe(Effect.provide(transportLayer));
        }),
      ),
  );

  it.live(
    "fails closed with zero direct-network fallback on missing proxy, non-loopback proxy, 407 proxy auth failure, and proxy shutdown",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const upstream = yield* startUpstreamTlsServer([CHAT_HOST]);
          const proxy = yield* startConnectProxy({
            username: "tailnet-user",
            password: "correct-password",
            upstreamPort: upstream.port,
            allowedHosts: new Set([CHAT_HOST]),
          });

          const dpopKey = yield* generateDpopKeyPair();

          // 1. Missing tailnet proxy
          const noProxyTransport = makeTransport({
            proxyFor: () => Option.none(),
            tlsCa: upstream.ca,
            nowMs: Effect.succeed(FIXED_NOW_MS),
          });
          const noProxyErr = yield* Effect.flip(
            noProxyTransport.pair(TARGET, Redacted.make("tok"), dpopKey),
          );
          assert.isTrue(isTransportError(noProxyErr));
          assert.strictEqual(noProxyErr.reason, "no-tailnet-proxy");

          // 2. Non-loopback proxy endpoint is refused
          const nonLoopbackEndpoint = create(ProxyEndpointSchema, {
            host: "192.0.2.10",
            port: 8080,
            username: "tailnet-user",
            password: "correct-password",
          });
          const nonLoopbackTransport = makeTransport({
            proxyFor: () => Option.some(nonLoopbackEndpoint),
            tlsCa: upstream.ca,
            nowMs: Effect.succeed(FIXED_NOW_MS),
          });
          const nonLoopbackErr = yield* Effect.flip(
            nonLoopbackTransport.pair(TARGET, Redacted.make("tok"), dpopKey),
          );
          assert.strictEqual(nonLoopbackErr.reason, "proxy-unavailable");

          // 3. Wrong Basic credentials -> 407 proxy-auth-failed
          const wrongPasswordEndpoint = create(ProxyEndpointSchema, {
            host: proxy.endpoint.host,
            port: proxy.endpoint.port,
            username: "tailnet-user",
            password: "wrong-password",
          });
          const badAuthTransport = makeTransport({
            proxyFor: () => Option.some(wrongPasswordEndpoint),
            tlsCa: upstream.ca,
            nowMs: Effect.succeed(FIXED_NOW_MS),
          });
          const authErr = yield* Effect.flip(
            badAuthTransport.pair(TARGET, Redacted.make("tok"), dpopKey),
          );
          assert.strictEqual(authErr.reason, "proxy-auth-failed");
          assert.strictEqual(authErr.status, 407);
          assert.strictEqual(proxy.authFailures.length, 1);

          // 4. Proxy shutdown -> proxy-unavailable (no direct fallback)
          yield* proxy.shutdown();
          const downTransport = makeTransport({
            proxyFor: () => Option.some(proxy.endpoint),
            tlsCa: upstream.ca,
            requestTimeout: Duration.seconds(2),
            nowMs: Effect.succeed(FIXED_NOW_MS),
          });
          const downErr = yield* Effect.flip(
            downTransport.pair(TARGET, Redacted.make("tok"), dpopKey),
          );
          assert.strictEqual(downErr.reason, "proxy-unavailable");
          assert.strictEqual(upstream.requests.length, 0);
          dpopKey.destroy();
        }),
      ),
  );

  it.live(
    "refuses TLS hostname mismatch, 3xx redirects, Bearer downgrade, unbounded session TTL, and invalid targets",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // 1. Wrong SAN hostname on TLS certificate
          const wrongCertUpstream = yield* startUpstreamTlsServer([
            "t3code.other.example.lazurio.io",
          ]);
          const wrongCertProxy = yield* startConnectProxy({
            username: "u",
            password: "p",
            upstreamPort: wrongCertUpstream.port,
            allowedHosts: new Set([CHAT_HOST]),
          });
          const wrongCertTransport = makeTransport({
            proxyFor: () => Option.some(wrongCertProxy.endpoint),
            tlsCa: wrongCertUpstream.ca,
            nowMs: Effect.succeed(FIXED_NOW_MS),
          });
          const dpopKey = yield* generateDpopKeyPair();
          const tlsErr = yield* Effect.flip(
            wrongCertTransport.pair(TARGET, Redacted.make("tok"), dpopKey),
          );
          assert.strictEqual(tlsErr.reason, "tls-failed");

          // 2. Valid cert upstream for redirect / downgrade / unbounded expiry / unsupported gateway checks
          const upstream = yield* startUpstreamTlsServer([CHAT_HOST]);
          const proxy = yield* startConnectProxy({
            username: "u",
            password: "p",
            upstreamPort: upstream.port,
            allowedHosts: new Set([CHAT_HOST]),
          });
          const transport = makeTransport({
            proxyFor: () => Option.some(proxy.endpoint),
            tlsCa: upstream.ca,
            nowMs: Effect.succeed(FIXED_NOW_MS),
          });

          // Older gateway without `gateway: { version: 1 }` -> unsupported-gateway (zero fallback)
          upstream.settings.useOverridePairingGateway = true;
          upstream.settings.overridePairingGateway = undefined;
          const missingGatewayErr = yield* Effect.flip(
            transport.pair(TARGET, Redacted.make("tok"), dpopKey),
          );
          assert.strictEqual(missingGatewayErr.reason, "unsupported-gateway");

          // Newer/mismatched gateway version -> unsupported-gateway
          upstream.settings.overridePairingGateway = { version: 2 };
          const wrongGatewayVersionErr = yield* Effect.flip(
            transport.pair(TARGET, Redacted.make("tok"), dpopKey),
          );
          assert.strictEqual(wrongGatewayVersionErr.reason, "unsupported-gateway");
          upstream.settings.useOverridePairingGateway = false;
          upstream.settings.overridePairingGateway = undefined;

          // Clock skew 401 gateway_proof_clock vs generic 401 gateway_proof_invalid
          assert.isTrue(isGatewayClockSkewErrorCode("gateway_proof_clock"));
          assert.isFalse(isGatewayClockSkewErrorCode("gateway_proof_invalid"));
          assert.isFalse(isGatewayClockSkewErrorCode("lease_inactive"));
          assert.isTrue(isGatewayProofInvalidErrorCode("gateway_proof_invalid"));
          assert.isFalse(isGatewayProofInvalidErrorCode("gateway_proof_clock"));
          assert.strictEqual(
            parseGatewayErrorCode('{"error":"gateway_proof_invalid"}'),
            "gateway_proof_invalid",
          );
          assert.strictEqual(
            parseGatewayErrorCode('{"error":"gateway_proof_clock"}'),
            "gateway_proof_clock",
          );
          upstream.settings.statusByPath[PAIRING_PATH] = 401;
          upstream.settings.errorCodeByPath[PAIRING_PATH] = "gateway_proof_invalid";
          const pairClockErr = yield* Effect.flip(
            transport.pair(TARGET, Redacted.make("tok"), dpopKey),
          );
          assert.strictEqual(pairClockErr.reason, "http-status");
          assert.strictEqual(pairClockErr.status, 401);
          assert.strictEqual(pairClockErr.errorCode, "gateway_proof_invalid");
          upstream.settings.errorCodeByPath[PAIRING_PATH] = "gateway_proof_clock";
          const pairClockDedicatedErr = yield* Effect.flip(
            transport.pair(TARGET, Redacted.make("tok"), dpopKey),
          );
          assert.strictEqual(pairClockDedicatedErr.status, 401);
          assert.strictEqual(pairClockDedicatedErr.errorCode, "gateway_proof_clock");
          delete upstream.settings.statusByPath[PAIRING_PATH];
          delete upstream.settings.errorCodeByPath[PAIRING_PATH];

          // Redirect on pairing
          upstream.settings.redirectPath = PAIRING_PATH;
          const pairRedirectErr = yield* Effect.flip(
            transport.pair(TARGET, Redacted.make("tok"), dpopKey),
          );
          assert.strictEqual(pairRedirectErr.reason, "redirect-refused");
          assert.strictEqual(pairRedirectErr.status, 302);
          upstream.settings.redirectPath = undefined;

          // Unbounded >8h sessionExpiresAt on pairing
          upstream.settings.overridePairingSessionTtlMs = MAX_CHAT_SESSION_TTL_MS + 10 * 60 * 1000;
          const unboundedErr = yield* Effect.flip(
            transport.pair(TARGET, Redacted.make("tok"), dpopKey),
          );
          assert.strictEqual(unboundedErr.reason, "invalid-response");
          upstream.settings.overridePairingSessionTtlMs = undefined;

          // Bearer downgrade on /oauth/token
          const pairing = yield* transport.pair(TARGET, Redacted.make("tok"), dpopKey);
          upstream.settings.overrideTokenType = "Bearer";
          const bearerErr = yield* Effect.flip(
            transport.exchangeBootstrap(TARGET, pairing, dpopKey),
          );
          assert.strictEqual(bearerErr.reason, "invalid-response");
          upstream.settings.overrideTokenType = "DPoP";

          // Cross-environment pairing credential reuse refused
          const otherTarget: EnvironmentChatTarget = {
            environmentId: "env-02",
            chatOrigin: "https://t3code.env-02.example.lazurio.io",
          };
          const mismatchErr = yield* Effect.flip(
            transport.exchangeBootstrap(otherTarget, pairing, dpopKey),
          );
          assert.strictEqual(mismatchErr.reason, "invalid-target");

          // Redirect on WebSocket upgrade
          const grant = yield* transport.exchangeBootstrap(TARGET, pairing, dpopKey);
          const ticket = yield* transport.issueWebSocketTicket(TARGET, grant.accessToken, dpopKey);
          upstream.settings.redirectPath = WS_PATH;
          const wsRedirectErr = yield* Effect.flip(
            transport.connectWebSocket(TARGET, ticket, dpopKey),
          );
          assert.strictEqual(wsRedirectErr.reason, "redirect-refused");
          assert.strictEqual(wsRedirectErr.status, 302);
          upstream.settings.redirectPath = undefined;

          // Incompatible orchestration protocol version -> HTTP 426 websocket-upgrade-refused
          upstream.settings.expectedOrchestrationProtocol = "99";
          const protocolErr = yield* Effect.flip(
            transport.connectWebSocket(TARGET, ticket, dpopKey),
          );
          assert.strictEqual(protocolErr.reason, "websocket-upgrade-refused");
          assert.strictEqual(protocolErr.status, 426);
          upstream.settings.expectedOrchestrationProtocol = ORCHESTRATION_PROTOCOL_VERSION;

          // WS upgrade 401 gateway_proof_clock carries errorCode for clock-skew classification
          upstream.settings.wsUpgradeErrorCode = "gateway_proof_clock";
          const wsClockErr = yield* Effect.flip(
            transport.connectWebSocket(TARGET, ticket, dpopKey),
          );
          assert.strictEqual(wsClockErr.reason, "websocket-upgrade-refused");
          assert.strictEqual(wsClockErr.status, 401);
          assert.strictEqual(wsClockErr.errorCode, "gateway_proof_clock");
          upstream.settings.wsUpgradeErrorCode = undefined;
          dpopKey.destroy();

          // Invalid target shapes refused before touching proxy
          for (const badTarget of [
            { environmentId: "bad id with space", chatOrigin: TARGET.chatOrigin },
            { environmentId: "env-01", chatOrigin: `http://${CHAT_HOST}` },
            { environmentId: "env-01", chatOrigin: "https://launchpad.env-01.example.lazurio.io" },
            { environmentId: "env-01", chatOrigin: `https://${CHAT_HOST}:8443` },
            { environmentId: "env-01", chatOrigin: `https://user:pass@${CHAT_HOST}` },
            { environmentId: "env-01", chatOrigin: `https://${CHAT_HOST}/extra` },
            { environmentId: "env-01", chatOrigin: "https://t3code.evil.example.com" },
          ]) {
            assert.isTrue(Option.isSome(decodeTarget(badTarget)));
            const invalidErr = yield* Effect.flip(
              validateEnvironmentTarget(badTarget, () => Option.some(proxy.endpoint)),
            );
            assert.strictEqual(invalidErr.reason, "invalid-target");
          }
        }),
      ),
  );

  it.live(
    "reassembles valid fragmented WebSocket text frames and closes on masked, orphan-continuation, or oversized fragmented frames",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const upstream = yield* startUpstreamTlsServer([CHAT_HOST]);
          const proxy = yield* startConnectProxy({
            username: "u",
            password: "p",
            upstreamPort: upstream.port,
            allowedHosts: new Set([CHAT_HOST]),
          });
          const transport = makeTransport({
            proxyFor: () => Option.some(proxy.endpoint),
            tlsCa: upstream.ca,
            nowMs: Effect.succeed(FIXED_NOW_MS),
          });
          const dpopKey = yield* generateDpopKeyPair();
          const ticket = {
            ticket: Redacted.make(upstream.settings.wsTicketValue),
            expiresAtMs: FIXED_NOW_MS + 30_000,
          };

          // Valid fragmented message
          upstream.settings.wsMode = "fragmented";
          const fragWs = yield* transport.connectWebSocket(TARGET, ticket, dpopKey);
          const msg = yield* Stream.runHead(fragWs.messages);
          assert.isTrue(Option.isSome(msg));
          if (Option.isSome(msg)) assert.strictEqual(msg.value, "hello tailnet");
          yield* fragWs.close();
          assert.strictEqual((yield* Queue.take(upstream.wsClientCloseFrames)).code, 1000);

          // Masked server frame -> protocol error 1002
          upstream.settings.wsMode = "masked-frame";
          const maskedWs = yield* transport.connectWebSocket(TARGET, ticket, dpopKey);
          const maskedClose = yield* maskedWs.awaitClose;
          assert.strictEqual(maskedClose.code, 1002);
          assert.strictEqual((yield* Queue.take(upstream.wsClientCloseFrames)).code, 1002);

          // Orphan continuation frame -> protocol error 1002
          upstream.settings.wsMode = "orphan-continuation";
          const orphanWs = yield* transport.connectWebSocket(TARGET, ticket, dpopKey);
          const orphanClose = yield* orphanWs.awaitClose;
          assert.strictEqual(orphanClose.code, 1002);
          assert.strictEqual((yield* Queue.take(upstream.wsClientCloseFrames)).code, 1002);

          // Oversized fragmented message (>1 MiB) -> 1009 frame too large
          upstream.settings.wsMode = "oversized-fragment";
          const hugeWs = yield* transport.connectWebSocket(TARGET, ticket, dpopKey);
          const hugeClose = yield* hugeWs.awaitClose;
          assert.strictEqual(hugeClose.code, 1009);
          assert.strictEqual((yield* Queue.take(upstream.wsClientCloseFrames)).code, 1009);

          // Empty peer close frame: locally reports 1005, never sends reserved 1005 on the wire
          upstream.settings.wsMode = "empty-close";
          const emptyCloseWs = yield* transport.connectWebSocket(TARGET, ticket, dpopKey);
          const emptyClose = yield* emptyCloseWs.awaitClose;
          assert.strictEqual(emptyClose.code, 1005);
          assert.strictEqual(emptyClose.reason, "");
          const emptyCloseReply = yield* Queue.take(upstream.wsClientCloseFrames);
          assert.strictEqual(emptyCloseReply.payloadLength, 0);
          assert.isUndefined(emptyCloseReply.code);

          // Peer close with status code and reason: propagates both and replies with valid wire code
          upstream.settings.wsMode = "peer-close-4403";
          const revokedWs = yield* transport.connectWebSocket(TARGET, ticket, dpopKey);
          const revokedClose = yield* revokedWs.awaitClose;
          assert.strictEqual(revokedClose.code, 4403);
          assert.strictEqual(revokedClose.reason, "lease revoked");
          const revokedReply = yield* Queue.take(upstream.wsClientCloseFrames);
          assert.strictEqual(revokedReply.code, 4403);
          dpopKey.destroy();
        }),
      ),
  );

  it.live(
    "sends DPoP-authenticated binary HTTP requests, strips Set-Cookie, and relays binary /ws/voice frames with media tickets",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const upstream = yield* startUpstreamTlsServer([CHAT_HOST]);
          const proxy = yield* startConnectProxy({
            username: "u",
            password: "p",
            upstreamPort: upstream.port,
            allowedHosts: new Set([CHAT_HOST]),
          });
          const transport = makeTransport({
            proxyFor: () => Option.some(proxy.endpoint),
            tlsCa: upstream.ca,
            nowMs: Effect.succeed(FIXED_NOW_MS),
          });
          const dpopKey = yield* generateDpopKeyPair();
          const accessToken = Redacted.make("dpop-access-secret-1");

          // 1. Authenticated binary HTTP over CONNECT+TLS with DPoP proof, Set-Cookie stripped,
          //    and spoofed gateway headers stripped.
          const payload = new Uint8Array([0x01, 0x02, 0x03, 0xfe, 0xff]);
          const httpResponse = yield* transport.requestAuthenticatedHttp(
            TARGET,
            accessToken,
            dpopKey,
            {
              method: "POST",
              pathWithQuery: "/api/voice/transcribe?lang=cs",
              headers: {
                "content-type": "application/octet-stream",
                "Lazurio-Native-Lease": "spoofed-lease",
                "Lazurio-Gateway-DPoP": "spoofed-gateway-dpop",
              },
              body: payload,
              maxResponseBytes: 1024,
              timeout: Duration.seconds(5),
            },
          );
          assert.strictEqual(httpResponse.status, 200);
          assert.strictEqual(httpResponse.headers["content-type"], "application/octet-stream");
          assert.isUndefined(httpResponse.headers["set-cookie"]);
          assert.deepStrictEqual(
            Array.from(httpResponse.body),
            [0xaa, 0xbb, 0x01, 0x02, 0x03, 0xfe, 0xff],
          );
          const recordedHttp = upstream.requests.at(-1);
          assert.isDefined(recordedHttp);
          assert.strictEqual(recordedHttp?.url, "/api/voice/transcribe?lang=cs");
          assert.strictEqual(recordedHttp?.authorization, "DPoP dpop-access-secret-1");
          assert.isUndefined(recordedHttp?.nativeLease);
          assert.isUndefined(recordedHttp?.gatewayDpop);
          assert.isDefined(recordedHttp?.dpop);
          const expectedRelayAccessAth = NodeCrypto.createHash("sha256")
            .update("dpop-access-secret-1")
            .digest("base64url");
          assert.strictEqual(
            decodeJwtParts(recordedHttp?.dpop ?? "").payload["ath"],
            expectedRelayAccessAth,
          );
          assert.isUndefined(recordedHttp?.cookie);

          // 2. AbortSignal cancels requestAuthenticatedHttp promptly
          const aborted = yield* Effect.flip(
            transport.requestAuthenticatedHttp(TARGET, accessToken, dpopKey, {
              method: "POST",
              pathWithQuery: "/api/voice/transcribe",
              body: payload,
              maxResponseBytes: 1024,
              timeout: Duration.seconds(5),
              signal: AbortSignal.abort(),
            }),
          );
          assert.strictEqual(aborted.reason, "timeout");
          assert.include(aborted.message, "aborted");

          // 3. Media WS ticket hits WS_TICKET_MEDIA_PATH and binary 0x2 frames round-trip on /ws/voice
          const mediaTicket = yield* transport.issueWebSocketTicketFor(
            TARGET,
            accessToken,
            dpopKey,
            "media",
          );
          assert.strictEqual(
            Redacted.value(mediaTicket.ticket),
            `media-${upstream.settings.wsTicketValue}`,
          );
          const ticketReq = upstream.requests.at(-1);
          assert.strictEqual(ticketReq?.url, WS_TICKET_MEDIA_PATH);
          assert.isUndefined(ticketReq?.nativeLease);
          assert.isUndefined(ticketReq?.gatewayDpop);
          assert.strictEqual(
            decodeJwtParts(ticketReq?.dpop ?? "").payload["ath"],
            expectedRelayAccessAth,
          );

          const voiceWs = yield* transport.connectWebSocketPath(TARGET, mediaTicket, dpopKey, {
            path: WS_VOICE_PATH,
          });
          const voiceUpgradeReq = upstream.requests.at(-1);
          assert.isUndefined(voiceUpgradeReq?.nativeLease);
          assert.isDefined(voiceUpgradeReq?.dpop);
          assert.isUndefined(voiceUpgradeReq?.gatewayDpop);
          const voiceWsUrl = new URL(`https://${CHAT_HOST}${upstream.wsUpgradeUrls.at(-1) ?? ""}`);
          assert.strictEqual(voiceWsUrl.pathname, WS_VOICE_PATH);
          const voiceWsTicketParam = voiceWsUrl.searchParams.get("wsTicket") ?? "";
          assert.strictEqual(voiceWsTicketParam, Redacted.value(mediaTicket.ticket));
          const voiceDpopParam = voiceWsUrl.searchParams.get("dpop") ?? "";
          assert.strictEqual(voiceUpgradeReq?.dpop, voiceDpopParam);
          const expectedMediaTicketAth = NodeCrypto.createHash("sha256")
            .update(voiceWsTicketParam)
            .digest("base64url");
          const voiceDpop = decodeJwtParts(voiceDpopParam);
          assert.strictEqual(voiceDpop.payload["htm"], "GET");
          assert.strictEqual(voiceDpop.payload["htu"], `${TARGET.chatOrigin}${WS_VOICE_PATH}`);
          assert.strictEqual(voiceDpop.payload["ath"], expectedMediaTicketAth);
          const audioChunk = new Uint8Array([0x10, 0x20, 0x30, 0x40]);
          yield* voiceWs.send(audioChunk);
          const receivedFrame = yield* Stream.runHead(voiceWs.frames);
          assert.isTrue(Option.isSome(receivedFrame));
          if (Option.isSome(receivedFrame)) {
            assert.isTrue(receivedFrame.value instanceof Uint8Array);
            if (receivedFrame.value instanceof Uint8Array) {
              assert.deepStrictEqual(
                Array.from(receivedFrame.value),
                [0x5a, 0x10, 0x20, 0x30, 0x40],
              );
            }
          }
          assert.strictEqual(upstream.wsReceivedBinary.length, 1);
          assert.deepStrictEqual(
            Array.from(upstream.wsReceivedBinary[0] ?? []),
            [0x10, 0x20, 0x30, 0x40],
          );
          assert.isTrue(
            (upstream.wsUpgradeUrls.at(-1) ?? "").startsWith(`${WS_VOICE_PATH}?wsTicket=`),
          );
          yield* voiceWs.close();
          dpopKey.destroy();
        }),
      ),
  );

  it.live(
    "drains sustained WebSocket streams through a single shared queue without retaining frames for an absent consumer",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const upstream = yield* startUpstreamTlsServer([CHAT_HOST]);
          const proxy = yield* startConnectProxy({
            username: "u",
            password: "p",
            upstreamPort: upstream.port,
            allowedHosts: new Set([CHAT_HOST]),
          });
          const transport = makeTransport({
            proxyFor: () => Option.some(proxy.endpoint),
            tlsCa: upstream.ca,
            nowMs: Effect.succeed(FIXED_NOW_MS),
          });
          const dpopKey = yield* generateDpopKeyPair();
          const ticket: WebSocketTicket = {
            ticket: Redacted.make(upstream.settings.wsTicketValue),
            expiresAtMs: FIXED_NOW_MS + 30_000,
          };

          // 1. Session call path (connectWebSocket consuming only `messages`):
          //    after draining 200 text frames, `frames` must have 0 retained items.
          const sessionWs = yield* transport.connectWebSocket(TARGET, ticket, dpopKey);
          const sessionCount = 200;
          const sessionReadFiber = yield* sessionWs.messages.pipe(
            Stream.take(sessionCount),
            Stream.runCollect,
            Effect.forkChild,
          );
          for (let index = 0; index < sessionCount; index += 1) {
            yield* sessionWs.send(`msg-${index}`);
          }
          const sessionReceived = yield* Fiber.join(sessionReadFiber);
          assert.strictEqual(sessionReceived.length, sessionCount);
          assert.strictEqual(sessionReceived[0], "ack:msg-0");
          assert.strictEqual(sessionReceived[sessionCount - 1], `ack:msg-${sessionCount - 1}`);
          yield* sessionWs.close();
          yield* sessionWs.awaitClose;
          const leftoverFrames = yield* Stream.runCollect(sessionWs.frames);
          assert.strictEqual(leftoverFrames.length, 0);

          // 2. Relay call path (connectWebSocketPath consuming only `frames` with text + binary):
          //    after draining 200 mixed frames, `messages` must have 0 retained items.
          const relayWs = yield* transport.connectWebSocketPath(TARGET, ticket, dpopKey, {
            path: WS_VOICE_PATH,
          });
          const relayCount = 200;
          const relayReadFiber = yield* relayWs.frames.pipe(
            Stream.take(relayCount),
            Stream.runCollect,
            Effect.forkChild,
          );
          for (let index = 0; index < relayCount; index += 1) {
            if (index % 2 === 0) {
              yield* relayWs.send(`voice-ctrl-${index}`);
            } else {
              yield* relayWs.send(new Uint8Array([index & 0xff, 0x42]));
            }
          }
          const relayReceived = yield* Fiber.join(relayReadFiber);
          assert.strictEqual(relayReceived.length, relayCount);
          assert.strictEqual(relayReceived[0], "ack:voice-ctrl-0");
          assert.isTrue(relayReceived[1] instanceof Uint8Array);
          yield* relayWs.close();
          yield* relayWs.awaitClose;
          const leftoverMessages = yield* Stream.runCollect(relayWs.messages);
          assert.strictEqual(leftoverMessages.length, 0);

          dpopKey.destroy();
        }),
      ),
  );

  it("redacts query strings, fragments and credentials from URLs and transport errors", () => {
    const raw =
      "wss://user:secret@t3code.env-01.example.lazurio.io/ws?wsTicket=abc123&dpop=xyz#frag";
    const redacted = redactUrl(raw);
    assert.strictEqual(redacted, "wss://t3code.env-01.example.lazurio.io/ws");
    assert.notInclude(redacted, "secret");
    assert.notInclude(redacted, "abc123");
    assert.notInclude(redacted, "xyz");

    const error = new NativeChatTransportError({
      reason: "websocket-upgrade-refused",
      status: 401,
      url: raw,
      detail: `upgrade failed at ${raw}`,
    });
    assert.notInclude(error.message, "abc123");
    assert.notInclude(error.message, "xyz");
    assert.notInclude(error.message, "secret");
  });

  it("never calls global fetch and stays gated behind an off-by-default flag in main.ts", () => {
    const transportSource = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "NativeChatTransport.ts"),
      "utf8",
    );
    assert.notMatch(transportSource, /\bfetch\s*\(/u);
    assert.notMatch(transportSource, /\bglobalThis\.fetch\b/u);

    const mainSource = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "main.ts"), "utf8");
    const gateIndex = mainSource.indexOf("if (nativeChatEnabled) {");
    const transportCallIndex = mainSource.indexOf("NativeChatTransport.makeTransport(");
    assert.isAbove(gateIndex, 0);
    assert.isAbove(transportCallIndex, gateIndex);
  });
});

describe("confirmed Chat text", () => {
  const opening = (
    fixture: Effect.Success<typeof exchangeFixture>,
    exchanges: NativeChatTarget["receipt"][],
    textStore: ChatTextStore,
  ) => {
    const session = {
      webRequest: { onBeforeRequest() {} },
      isPersistent: () => false,
      getStoragePath: () => null,
      setPermissionRequestHandler() {},
      setPermissionCheckHandler() {},
      setDevicePermissionHandler() {},
      setDisplayMediaRequestHandler() {},
    };
    class Frame {
      readonly parent = null;
      readonly top = this;
      readonly url = LOCAL_ENTRY;
      detached = false;
      isDestroyed = () => this.detached;
    }
    const sender = {
      id: 1,
      session,
      mainFrame: new Frame(),
      isDestroyed: () => false,
      once() {},
      close() {},
      on: (_: string, start: (event: object) => void) =>
        start({ url: LOCAL_ENTRY, isMainFrame: true }),
      loadURL: () => Promise.resolve(),
    };
    const host = makeChatOpening({
      textStore,
      hostVersion: "lazurio.remote-desktop-bridge.v3",
      clientVersion: "lazurio.remote-desktop-bridge.v3",
      currentAccount: fixture.currentAccount,
      readBindings: () => ({ exchanges, registered: [] }),
      electron: {
        session: { fromPartition: () => session },
        WebContentsView: class {
          readonly webContents = sender;
        },
      } as unknown as Parameters<typeof makeChatOpening>[0]["electron"],
      prepare: () => Effect.void,
    });
    return { host, event: { sender, senderFrame: sender.mainFrame } };
  };
  const read = { kind: "read", threadId: "one" } as const;
  const draft = {
    kind: "draft",
    threadId: "one",
    base: 0,
    revision: 1,
    text: " A \r\n",
  } as const;
  const stash = { ...draft, kind: "stash", order: 1 } as const;
  const fixture = Effect.gen(function* () {
    const f = yield* exchangeFixture;
    const exchanges: NativeChatTarget["receipt"][] = [];
    type Snapshot = ReturnType<ChatTextStore["read"]>;
    const drafts = new Map<string, Pick<Snapshot, "draft" | "through">>();
    const lists = new Map<string, Pick<Snapshot, "stash" | "lastOrder">>();
    const empty = { stash: Object.freeze([]), lastOrder: 0 };
    const keys = (owner: Parameters<ChatTextStore["read"]>[0]) => {
      const { threadId, assignment } = Redacted.value(owner);
      return { thread: JSON.stringify([assignment, threadId]), list: JSON.stringify(assignment) };
    };
    const snapshot = (owner: Parameters<ChatTextStore["read"]>[0]) => {
      const { thread, list } = keys(owner);
      return Object.freeze({
        ...(drafts.get(thread) ?? { draft: null, through: 0 }),
        ...(lists.get(list) ?? empty),
      });
    };
    const counts = { reads: 0, hits: 0, effects: 0 };
    const mode: { failure: "none" | "failed" | "uncertain" } = { failure: "none" };
    const store: ChatTextStore = {
      read(owner) {
        counts.reads++;
        const { thread, list } = keys(owner);
        if (drafts.has(thread) || lists.has(list)) counts.hits++;
        return snapshot(owner);
      },
      current: (owner, previous, part) => {
        const value = snapshot(owner);
        return (
          value.draft === previous.draft &&
          (part === "draft" ||
            (value.through === previous.through && value.stash === previous.stash))
        );
      },
      commit(owner, previous, next) {
        if (!store.current(owner, previous, "thread") || mode.failure === "failed") return "failed";
        const { thread, list } = keys(owner);
        const { draft, through, stash, lastOrder } = next;
        drafts.set(thread, { draft, through });
        if (stash !== previous.stash) lists.set(list, { stash, lastOrder });
        counts.effects++;
        return mode.failure === "uncertain" ? "uncertain" : "committed";
      },
    };
    const open = Effect.gen(function* () {
      const { host, event } = opening(f, exchanges, store);
      const view = Option.getOrThrow(yield* host.open);
      const results: ChatTextResult[] = [];
      const run = (target: NativeChatTarget, request: ChatTextRequest, source = event) =>
        view
          .runText(source, target, request, (result) => {
            results.push(result);
          })
          .pipe(f.withClock);
      const lastRead = () => {
        const last = results.at(-1);
        if (last?.kind !== "read") throw Error("missing read");
        return Redacted.value(last.value);
      };
      return { run, results, lastRead, host, event };
    });
    const add = Effect.gen(function* () {
      const receipt = yield* f.make();
      exchanges.push(receipt);
      const binding = (yield* f.select(exchanges)).find(
        (b) => Redacted.value(b).environmentId === f.state.d,
      );
      if (!binding) throw Error("missing binding");
      return { receipt, binding };
    });
    const x = yield* add;
    return { f, x, add, open, counts, mode, ...(yield* open) };
  });

  // Pause one account lookup, including the last lookup before synchronous delivery.
  const hold = <A>(c: Effect.Success<typeof fixture>, task: Effect.Effect<A>, lookup: number) =>
    Effect.gen(function* () {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<ChatAccountSnapshot>();
      const account = c.f.state.account;
      let n = 0;
      c.f.state.account = Effect.suspend(() => {
        if (++n !== lookup) return account;
        entered.resolve();
        return Effect.promise(() => resume.promise);
      });
      const pending = yield* Effect.forkChild(task);
      yield* Effect.promise(() => entered.promise);
      c.f.state.account = account;
      return (value = verified) => {
        resume.resolve(value);
        return Fiber.join(pending);
      };
    });

  it.live(
    "shares ordered entries across threads and moves the last unsaved text exactly once",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const c = yield* fixture;
          const run = (request: ChatTextRequest) => c.run(c.x, request);
          const other = { ...read, threadId: "two" };
          assert.strictEqual(yield* run(stash), "delivered");
          assert.strictEqual(yield* run(other), "delivered");
          assert.strictEqual(c.lastRead().stash.length, 1);
          const second = { ...stash, threadId: "two", text: "different", order: 2 };
          assert.strictEqual(yield* run(second), "delivered");
          assert.strictEqual(yield* run(read), "delivered");
          const [newest, oldest] = c.lastRead().stash;
          assert.isDefined(oldest);
          assert.isDefined(newest);
          assert.notStrictEqual(newest.entryId, oldest.entryId);
          assert.strictEqual(
            yield* run({ ...draft, threadId: "two", base: 2, revision: 3, text: "prefix" }),
            "delivered",
          );
          const take = {
            kind: "take",
            threadId: "two",
            entryId: oldest.entryId,
            base: 3,
            revision: 4,
            text: "prefix + more",
          } as const;
          assert.strictEqual(yield* run({ ...take, base: 1 }), "failed");
          assert.strictEqual(yield* run({ ...take, revision: 3 }), "failed");
          const delayed = yield* hold(c, run(stash), 2);
          c.mode.failure = "uncertain";
          assert.strictEqual(yield* run(take), "uncertain");
          c.mode.failure = "none";
          assert.strictEqual(yield* delayed(), "failed");
          const next = yield* c.open;
          assert.strictEqual(yield* next.run(c.x, take), "uncertain");
          assert.strictEqual(yield* next.run(c.x, stash), "failed");
          assert.strictEqual(yield* next.run(c.x, draft), "failed");
          assert.strictEqual(yield* next.run(c.x, other), "delivered");
          assert.deepStrictEqual(next.lastRead().draft, {
            revision: 5,
            text: "prefix + more\n\n" + draft.text,
          });
          assert.deepStrictEqual(next.lastRead().stash, [newest]);
          assert.strictEqual(c.counts.effects, 4);
        }),
      ),
  );

  it.live("rejects a pending take when the destination became empty again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const c = yield* fixture;
        assert.strictEqual(yield* c.run(c.x, stash), "delivered");
        assert.strictEqual(yield* c.run(c.x, read), "delivered");
        const [source] = c.lastRead().stash;
        assert.isDefined(source);
        const pending = yield* hold(
          c,
          c.run(c.x, {
            kind: "take",
            threadId: "two",
            entryId: source.entryId,
            base: 0,
            revision: 7,
            text: "pending",
          }),
          2,
        );
        assert.strictEqual(yield* c.run(c.x, { ...stash, threadId: "two", order: 2 }), "delivered");
        assert.strictEqual(yield* pending(), "failed");
        assert.strictEqual(yield* c.run(c.x, { ...read, threadId: "two" }), "delivered");
        assert.isNull(c.lastRead().draft);
        assert.strictEqual(c.lastRead().stash.length, 2);
      }),
    ),
  );

  it.live("orders rapid gestures in one thread or explicitly refuses a late first gesture", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const reverse of [false, true]) {
          const c = yield* fixture;
          const second = { ...stash, base: reverse ? 0 : 2, revision: 3, text: "next", order: 2 };
          const first = yield* hold(c, c.run(c.x, stash), reverse ? 2 : 4);
          assert.strictEqual(yield* c.run(c.x, second), "delivered");
          assert.strictEqual(yield* first(), reverse ? "failed" : "uncertain");
          assert.strictEqual(yield* c.run(c.x, read), "delivered");
          assert.deepStrictEqual(
            c.lastRead().stash.map((e) => e.text),
            reverse ? [second.text] : [second.text, stash.text],
          );
          assert.strictEqual(yield* c.run(c.x, stash), reverse ? "failed" : "delivered");
          assert.strictEqual(c.counts.effects, reverse ? 1 : 2);
          if (reverse) {
            // The editor retained the refused text. A new gesture needs a fresh edit.
            const fresh = { ...stash, base: 4, revision: 5, order: 3 };
            assert.strictEqual(yield* c.run(c.x, fresh), "delivered");
            assert.strictEqual(yield* c.run(c.x, read), "delivered");
            assert.deepStrictEqual(
              c.lastRead().stash.map((e) => e.text),
              [stash.text, second.text],
            );
          }
        }
      }),
    ),
  );

  it.live("retires the order and identity on removal and ignores an obsolete list read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const c = yield* fixture;
        const run = (q: ChatTextRequest) => c.run(c.x, q);
        assert.strictEqual(yield* run(stash), "delivered");
        const stale = yield* hold(c, run({ ...read, threadId: "two" }), 4);
        assert.strictEqual(yield* run(read), "delivered");
        const [first] = c.lastRead().stash;
        assert.isDefined(first);
        const remove = { kind: "remove", threadId: "two", entryId: first.entryId } as const;
        assert.strictEqual(yield* run(remove), "delivered");
        assert.strictEqual(yield* stale(), "skipped");
        assert.strictEqual(yield* run({ ...stash, threadId: "two" }), "failed");
        assert.strictEqual(yield* run({ ...stash, order: 2 }), "failed");
        assert.strictEqual(yield* run({ ...stash, base: 2, revision: 3, order: 2 }), "failed");
        const later = { ...stash, base: 2, revision: 3, order: 3 };
        assert.strictEqual(yield* run(later), "delivered");
        assert.strictEqual(yield* run(remove), "uncertain");
        assert.strictEqual(yield* run(read), "delivered");
        const [live] = c.lastRead().stash;
        assert.isDefined(live);
        assert.notStrictEqual(live.entryId, remove.entryId);
        const take = {
          ...read,
          kind: "take",
          entryId: live.entryId,
          revision: 4,
          base: 4,
          text: "",
        } as const;
        const ack = yield* hold(c, run(take), 4);
        assert.strictEqual(
          yield* run({ ...draft, base: 5, revision: 6, text: "newer" }),
          "delivered",
        );
        assert.strictEqual(yield* ack(), "uncertain");
        assert.strictEqual(yield* run(take), "uncertain");
        assert.strictEqual(yield* run(read), "delivered");
        assert.strictEqual(c.lastRead().draft?.text, "newer");
        assert.strictEqual(c.lastRead().stash.length, 0);
        assert.strictEqual(c.counts.effects, 5);
      }),
    ),
  );

  it.live.each([
    { release: "take", newer: false },
    { release: "take", newer: true },
    { release: "remove", newer: false },
    { release: "remove", newer: true },
  ] as const)(
    "retires a full-list gesture across $release with newer typing = $newer",
    ({ release, newer }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const c = yield* fixture;
          const run = (q: ChatTextRequest) => c.run(c.x, q);
          for (let order = 1; order <= 100; order++) {
            const base = (order - 1) * 2;
            assert.strictEqual(
              yield* run({ ...stash, threadId: "two", base, revision: base + 1, order }),
              "delivered",
            );
          }
          assert.strictEqual(yield* run(draft), "delivered");
          const waiting = { ...stash, base: 1, order: 101 };
          const delayed = yield* hold(c, run(waiting), 2);
          assert.strictEqual(yield* run(waiting), "failed");
          assert.strictEqual(c.counts.effects, 101);
          const edit = newer ? { ...draft, base: 1, revision: 2, text: "newer" } : draft;
          if (newer) assert.strictEqual(yield* run(edit), "delivered");
          const entryId = JSON.stringify(["two", 1]);
          assert.strictEqual(
            yield* run(
              release === "remove"
                ? { kind: release, threadId: "three", entryId }
                : { kind: release, threadId: "three", entryId, base: 0, revision: 0, text: "" },
            ),
            "delivered",
          );
          const effects = c.counts.effects;
          assert.strictEqual(yield* delayed(), "failed");
          assert.strictEqual(yield* run({ ...stash, threadId: "four", order: 101 }), "failed");
          assert.strictEqual(c.counts.effects, effects);
          assert.strictEqual(yield* run(read), "delivered");
          assert.strictEqual(c.lastRead().stash.length, 99);
          assert.strictEqual(c.lastRead().lastOrder, 100);
          assert.strictEqual(c.lastRead().draft?.text, edit.text);
          const fresh = { ...waiting, order: 102 };
          assert.strictEqual(yield* run(fresh), "delivered");
          assert.strictEqual(yield* run(waiting), "failed");
          assert.strictEqual(yield* run(fresh), "delivered");
          assert.strictEqual(c.counts.effects, effects + 1);
          assert.strictEqual(yield* run(read), "delivered");
          assert.strictEqual(c.lastRead().stash.length, 100);
          assert.strictEqual(c.lastRead().draft?.text, newer ? edit.text : undefined);
        }),
      ),
  );

  it.live.each([0, 1])(
    "checks the previous edit verbatim after a newer save from base %i",
    (base) =>
      Effect.scoped(
        Effect.gen(function* () {
          const c = yield* fixture;
          const run = (q: ChatTextRequest) => c.run(c.x, q);
          assert.strictEqual(yield* run(draft), "delivered");
          const collision = { ...stash, base, text: "collision" };
          const duplicate = yield* hold(c, run(collision), 2);
          const valid = yield* hold(c, run({ ...stash, base, order: 3 }), 2);
          assert.strictEqual(yield* run(collision), "failed");
          assert.strictEqual(
            yield* run({ ...draft, base: 1, revision: 2, text: "newer" }),
            "delivered",
          );
          assert.strictEqual(yield* duplicate(), "failed");
          assert.strictEqual(yield* run({ ...collision, order: 2 }), "failed");
          assert.strictEqual(c.counts.effects, 2);
          assert.strictEqual(yield* valid(), "delivered");
          assert.strictEqual(yield* run(read), "delivered");
          assert.strictEqual(c.lastRead().draft?.text, "newer");
          assert.deepStrictEqual(
            c.lastRead().stash.map((e) => e.text),
            [draft.text],
          );
        }),
      ),
  );

  it.live("preserves every destination character and separates only nonempty text", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const text of [
          "",
          "abc",
          "abc  ",
          "  ",
          "\t \r\n",
          "abc\r\n\t",
          "abc\u00a0",
          "\n\n",
        ]) {
          const c = yield* fixture;
          assert.strictEqual(yield* c.run(c.x, stash), "delivered");
          assert.strictEqual(
            yield* c.run(c.x, {
              kind: "take",
              threadId: "two",
              entryId: JSON.stringify(["one", 1]),
              base: 0,
              revision: 1,
              text,
            }),
            "delivered",
          );
          assert.strictEqual(yield* c.run(c.x, { ...read, threadId: "two" }), "delivered");
          assert.strictEqual(
            c.lastRead().draft?.text,
            (text === "" ? "" : text + "\n\n") + draft.text,
          );
        }
      }),
    ),
  );

  it.live("requires a fresh revision and gesture for normalized text", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const c = yield* fixture;
        const normalized = { ...stash, base: 1, text: draft.text.trim() };
        assert.strictEqual(yield* c.run(c.x, draft), "delivered");
        assert.strictEqual(yield* c.run(c.x, normalized), "failed");
        assert.strictEqual(yield* c.run(c.x, { ...normalized, revision: 2 }), "failed");
        assert.strictEqual(
          yield* c.run(c.x, { ...normalized, revision: 2, order: 2 }),
          "delivered",
        );
        assert.strictEqual(yield* c.run(c.x, read), "delivered");
        assert.strictEqual(c.lastRead().stash[0]?.text, normalized.text);
        assert.strictEqual(c.lastRead().stash[0]?.revision, 2);
        assert.strictEqual(c.counts.effects, 2);
      }),
    ),
  );

  it.live("refuses unverifiable older edits and forgets failed orders on a fresh opening", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const c = yield* fixture;
        const run = (q: ChatTextRequest) => c.run(c.x, q);
        assert.strictEqual(yield* run(draft), "delivered");
        assert.strictEqual(
          yield* run({ ...draft, base: 1, revision: 2, text: "two" }),
          "delivered",
        );
        assert.strictEqual(
          yield* run({ ...draft, base: 2, revision: 3, text: "three" }),
          "delivered",
        );
        assert.strictEqual(yield* run({ ...stash, order: 4 }), "failed");
        const older = { ...stash, base: 2, revision: 2, text: "two" };
        assert.strictEqual(yield* run({ ...older, order: 3 }), "failed");
        assert.strictEqual(c.counts.effects, 3);
        c.host.dispose();
        const next = yield* c.open;
        assert.strictEqual(yield* next.run(c.x, older), "failed");
        assert.strictEqual(yield* next.run(c.x, read), "delivered");
        assert.strictEqual(next.lastRead().draft?.text, "three");
        assert.strictEqual(next.lastRead().lastOrder, 0);
        assert.strictEqual(
          yield* next.run(c.x, { ...stash, base: 3, revision: 3, text: "three", order: 2 }),
          "delivered",
        );
        assert.strictEqual(c.counts.effects, 4);
      }),
    ),
  );

  it.live("keeps 100 entries and the draft until an explicit new gesture succeeds", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const c = yield* fixture;
        const run = (q: ChatTextRequest) => c.run(c.x, q);
        for (let order = 1; order <= 100; order++) {
          const threadId = order % 2 ? "one" : "two";
          const base = 2 * Math.floor((order - 1) / 2);
          assert.strictEqual(
            yield* run({ ...stash, threadId, order, base, revision: base + 1 }),
            "delivered",
          );
        }
        assert.strictEqual(
          yield* run({ ...draft, base: 100, revision: 101, text: "prefix" }),
          "delivered",
        );
        const quick = {
          ...stash,
          base: 101,
          revision: 102,
          order: 101,
          text: "prefix with unsaved suffix  ",
        };
        assert.strictEqual(yield* run(quick), "failed");
        assert.strictEqual(yield* run(read), "delivered");
        const full = c.lastRead();
        assert.strictEqual(full.draft?.text, "prefix");
        assert.deepStrictEqual(
          full.stash.map((e) => e.order),
          Array.from({ length: 100 }, (_, i) => 100 - i),
        );
        const [latest] = full.stash;
        assert.isDefined(latest);
        assert.strictEqual(
          yield* run({ ...read, kind: "remove", entryId: latest.entryId }),
          "delivered",
        );
        assert.strictEqual(yield* run({ ...quick, order: 102 }), "delivered");
        assert.strictEqual(yield* run(read), "delivered");
        assert.isNull(c.lastRead().draft);
        assert.strictEqual(c.lastRead().stash.length, 100);
        assert.strictEqual(c.lastRead().stash[0]?.text, quick.text);
      }),
    ),
  );

  it.live("keeps a pending edit and refuses an outdated base or a reused gesture", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const c = yield* fixture;
        const run = (q: ChatTextRequest) => c.run(c.x, q);
        assert.strictEqual(yield* run(draft), "delivered");
        const quick = { ...stash, base: 1, revision: 2, text: "original + last edit" };
        const ack = yield* hold(c, run(quick), 4);
        const newer = { ...draft, base: 3, revision: 4, text: "typed during the save" };
        assert.strictEqual(yield* run(newer), "delivered");
        assert.strictEqual(yield* ack(), "uncertain");
        assert.strictEqual(yield* run(quick), "delivered");
        assert.strictEqual(yield* run({ ...stash, threadId: "two" }), "failed");
        assert.strictEqual(yield* run({ ...quick, order: 2, revision: 5 }), "failed");
        assert.strictEqual(yield* run({ ...newer, base: 1, revision: 5 }), "failed");
        assert.strictEqual(yield* run(read), "delivered");
        assert.strictEqual(c.lastRead().draft?.text, newer.text);
        assert.deepStrictEqual(
          c.lastRead().stash.map((e) => e.text),
          [quick.text],
        );
        assert.strictEqual(c.counts.effects, 3);
      }),
    ),
  );

  it.live("keeps Y's original move when X is replaced before commit or delivery", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const lookup of [2, 4]) {
          const c = yield* fixture;
          const { state } = c.f;
          state.d = "55555555-5555-4555-8555-555555555555";
          state.t = "other";
          state.origin = "https://" + otherHost;
          const y = yield* c.add;
          assert.strictEqual(yield* c.run(c.x, stash), "delivered");
          assert.strictEqual(yield* c.run(y, { ...stash, text: "Y" }), "delivered");
          assert.strictEqual(yield* c.run(y, read), "delivered");
          const [item] = c.lastRead().stash;
          assert.isDefined(item);
          const take = {
            kind: "take",
            threadId: "two",
            entryId: item.entryId,
            base: 0,
            revision: 0,
            text: "",
          } as const;
          const old = yield* hold(c, c.run(c.x, take), lookup);
          const live = yield* hold(c, c.run(y, take), 2);
          retireNativeChatExchange(c.x.receipt);
          state.d = selection.environmentId;
          state.t = installation;
          state.origin = selection.origin;
          state.reassigned = true;
          const fresh = yield* c.add;
          assert.strictEqual(yield* live(), "delivered");
          assert.strictEqual(yield* c.run(fresh, read), "delivered");
          assert.strictEqual(c.lastRead().stash.length, 0);
          assert.strictEqual(yield* c.run(fresh, { ...stash, text: "fresh" }), "delivered");
          const before = { ...c.counts };
          assert.strictEqual(yield* old(), lookup === 2 ? "skipped" : "uncertain");
          assert.deepStrictEqual(c.counts, before);
          assert.strictEqual(yield* c.run(y, { ...read, threadId: "two" }), "delivered");
          assert.strictEqual(c.lastRead().draft?.text, "Y");
          assert.strictEqual(c.lastRead().stash.length, 0);
          assert.strictEqual(c.counts.effects, lookup === 2 ? 4 : 5);
        }
      }),
    ),
  );

  it.live("never starts a deferred read or write after withdrawal; preserves Y and fresh X", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const request of [read, draft, stash])
          for (const order of ["X", "Y"])
            for (const replacement of ["same", "rotation", "reassignment"]) {
              const c = yield* fixture;
              const { state } = c.f;
              state.d = "55555555-5555-4555-8555-555555555555";
              state.t = "other";
              state.origin = "https://" + otherHost;
              const y = yield* c.add;
              const old = yield* hold(c, c.run(c.x, request), 2);
              const live = yield* hold(c, c.run(y, draft), 1);
              retireNativeChatExchange(c.x.receipt);
              state.d = selection.environmentId;
              state.t = installation;
              state.origin = selection.origin;
              state.reassigned = replacement === "reassignment";
              if (replacement === "rotation")
                state.previous = {
                  installationId: installation,
                  sessionExpiresAtMs: state.now + 30_000,
                };
              const next = yield* c.add;
              if (order === "X") {
                assert.strictEqual(yield* old(), "skipped");
                assert.deepStrictEqual(c.counts, { reads: 0, hits: 0, effects: 0 });
              }
              assert.strictEqual(yield* live(), "delivered");
              assert.strictEqual(yield* c.run(next, draft), "delivered");
              if (order === "Y") assert.strictEqual(yield* old(), "skipped");
              assert.deepStrictEqual(c.counts, { reads: 2, hits: 0, effects: 2 });
              assert.strictEqual(yield* c.run(y, read), "delivered");
              assert.strictEqual(c.lastRead().draft?.text, draft.text);
            }
      }),
    ),
  );

  it.live("keeps the original request, document and thread and never replays an effect", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const c = yield* fixture;
        const input = { ...draft };
        const task = c.run(c.x, input);
        Object.assign(input, { threadId: "two", revision: 2, text: "changed" });
        const finish = yield* hold(c, task, 1);
        assert.strictEqual(yield* finish(), "delivered");
        assert.strictEqual(yield* task, "skipped");
        assert.strictEqual(yield* c.run(c.x, { ...read, threadId: "two" }), "delivered");
        assert.isNull(c.lastRead().draft);
        assert.deepStrictEqual(c.counts, { reads: 2, hits: 0, effects: 1 });
        assert.strictEqual(yield* c.run(c.x, read), "delivered");
        assert.deepStrictEqual(c.lastRead().draft, { revision: 1, text: draft.text });
        const foreign = yield* c.open;
        assert.strictEqual(yield* c.run(c.x, read, foreign.event), "skipped");
        const copy = { ...c.x, binding: Redacted.make({ ...Redacted.value(c.x.binding) }) };
        assert.strictEqual(yield* c.run(copy, read), "skipped");
        const release = yield* hold(c, c.run(c.x, read), 4);
        c.event.senderFrame.detached = true;
        assert.strictEqual(yield* release(), "skipped");
        assert.strictEqual(c.results.length, 3);
        assert.deepStrictEqual(c.counts, { reads: 4, hits: 2, effects: 1 });
      }),
    ),
  );

  it.live("separates reauthentication from replacement and unproven access", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const change of [
          "session",
          "issuer",
          "duration",
          "installation",
          "directory",
          "origin",
          "legacy",
          "service",
        ]) {
          const c = yield* fixture;
          assert.strictEqual(yield* c.run(c.x, draft), "delivered");
          c.host.dispose();
          retireNativeChatExchange(c.x.receipt);
          const { state } = c.f;
          state.authSessionId = "next-session";
          state.account = Effect.succeed({
            ...verified,
            sessionId: Option.some(state.authSessionId),
            account:
              change === "issuer"
                ? Option.some({
                    ...Option.getOrThrow(verified.account),
                    issuer: "https://other.example",
                  })
                : verified.account,
          });
          state.personal = change === "legacy";
          state.service = change === "service";
          state.reassigned = change === "duration";
          if (change === "origin") state.origin = "https://" + otherHost;
          if (change === "installation") state.t = "replacement";
          if (change === "directory") state.d = "55555555-5555-4555-8555-555555555555";
          const other = yield* c.open;
          const next = yield* c.add;
          assert.strictEqual(yield* other.run(c.x, read), "skipped");
          if (state.personal || state.service) {
            assert.strictEqual(yield* other.run(next, read), "skipped");
            assert.strictEqual(yield* other.run(next, stash), "skipped");
            assert.strictEqual(c.counts.reads, 1);
          } else {
            assert.strictEqual(yield* other.run(next, read), "delivered");
            assert.strictEqual(
              other.lastRead().draft?.text,
              change === "session" ? draft.text : undefined,
            );
          }
          assert.strictEqual(c.counts.hits, change === "session" ? 1 : 0);
          assert.strictEqual(c.counts.effects, 1);
        }
      }),
    ),
  );

  it.live(
    "retains distinct stashes and replays only the identical confirmed edit after a lost reply",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const c = yield* fixture;
          c.mode.failure = "failed";
          assert.strictEqual(yield* c.run(c.x, stash), "failed");
          assert.strictEqual(c.counts.effects, 0);
          c.mode.failure = "uncertain";
          assert.strictEqual(yield* c.run(c.x, stash), "failed");
          const retry = { ...stash, order: 2 };
          assert.strictEqual(yield* c.run(c.x, retry), "uncertain");
          assert.strictEqual(c.results.length, 0);
          c.host.dispose();
          const next = yield* c.open;
          c.mode.failure = "none";
          assert.strictEqual(yield* next.run(c.x, retry), "delivered");
          const receipt = next.results.at(-1);
          assert.deepStrictEqual(receipt, {
            kind: "stash",
            threadId: "one",
            entryId: JSON.stringify(["one", 1]),
            revision: 1,
          });
          assert.strictEqual(c.counts.effects, 1);
          for (const conflict of [{ text: draft.text.trim() }, { revision: 2 }, { order: 3 }]) {
            assert.strictEqual(yield* next.run(c.x, { ...retry, ...conflict }), "failed");
          }
          assert.strictEqual(
            yield* next.run(c.x, { ...stash, threadId: "two", order: 4 }),
            "delivered",
          );
          assert.strictEqual(
            yield* next.run(c.x, { ...draft, base: 2, revision: 4, text: "new" }),
            "delivered",
          );
          assert.strictEqual(
            yield* next.run(c.x, { ...stash, order: 5, base: 2, revision: 3 }),
            "delivered",
          );
          assert.strictEqual(yield* next.run(c.x, retry), "delivered");
          assert.deepStrictEqual(next.results.at(-1), receipt);
          assert.strictEqual(yield* next.run(c.x, draft), "failed");
          assert.strictEqual(yield* next.run(c.x, read), "delivered");
          assert.deepStrictEqual(next.lastRead().draft, { revision: 4, text: "new" });
          assert.deepStrictEqual(
            next.lastRead().stash.map((e) => [e.order, e.text]),
            [
              [5, draft.text],
              [4, draft.text],
              [2, draft.text],
            ],
          );
          assert.strictEqual(yield* next.run(c.x, { ...read, threadId: "two" }), "delivered");
          assert.strictEqual(next.lastRead().stash.length, 3);
          assert.strictEqual(c.counts.effects, 4);
        }),
      ),
  );

  it.live("checks account and opening before access and delivery, even after a commit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const phase of [2, 4])
          for (const request of [read, stash])
            for (const change of ["logout", "account", "replace", "expiry"]) {
              const c = yield* fixture;
              const finish = yield* hold(c, c.run(c.x, request), phase);
              if (change === "expiry") c.f.state.now += 240_001;
              if (change === "logout") c.host.dispose();
              if (change === "replace") retireNativeChatExchange(c.x.receipt);
              const changed = {
                ...verified,
                account: Option.some({ ...Option.getOrThrow(verified.account), subject: "other" }),
              };
              const committed = phase === 4 && request.kind === "stash";
              assert.strictEqual(
                yield* finish(change === "account" ? changed : verified),
                committed ? "uncertain" : "skipped",
              );
              assert.deepStrictEqual(c.counts, {
                reads: phase === 4 ? 1 : 0,
                hits: 0,
                effects: committed ? 1 : 0,
              });
              assert.strictEqual(c.results.length, 0);
            }
      }),
    ),
  );

  it.live("does not deliver a superseded read or let late writes roll back newer edits", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const c = yield* fixture;
        const early = yield* hold(c, c.run(c.x, draft), 2);
        const ack = yield* hold(c, c.run(c.x, { ...draft, revision: 2, text: "second" }), 4);
        const pending = yield* hold(c, c.run(c.x, read), 4);
        assert.strictEqual(yield* c.run(c.x, { ...draft, base: 2, revision: 3 }), "delivered");
        assert.strictEqual(yield* early(), "failed");
        assert.strictEqual(yield* pending(), "skipped");
        assert.strictEqual(yield* ack(), "uncertain");
        assert.deepStrictEqual(
          c.results.map((r) => (r.kind === "draft" ? r.revision : 0)),
          [3],
        );
        assert.strictEqual(yield* c.run(c.x, read), "delivered");
        assert.strictEqual(c.lastRead().draft?.revision, 3);
        assert.strictEqual(c.counts.effects, 2);
      }),
    ),
  );

  it.live("preserves the pending confirmation for a newer draft when the older stash arrives", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const c = yield* fixture;
        const newer = { ...draft, revision: 2, text: "second" };
        const ack = yield* hold(c, c.run(c.x, newer), 4);
        assert.strictEqual(yield* c.run(c.x, stash), "delivered");
        assert.strictEqual(yield* ack(), "delivered");
        assert.strictEqual(yield* c.run(c.x, read), "delivered");
        assert.strictEqual(c.lastRead().draft?.revision, 2);
        assert.strictEqual(c.lastRead().stash[0]?.revision, 1);
        assert.strictEqual(c.counts.effects, 2);
      }),
    ),
  );
  it.live("moves only a matching version, once, and recovers a lost reply on another opening", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const c = yield* fixture;
        for (const request of [
          { ...draft, revision: 0 },
          { ...stash, order: 0 },
          { ...read, threadId: " " },
        ]) {
          assert.strictEqual(yield* c.run(c.x, request), "failed");
        }
        assert.strictEqual(c.counts.reads, 0);
        assert.strictEqual(yield* c.run(c.x, draft), "delivered");
        assert.strictEqual(yield* c.run(c.x, { ...stash, text: draft.text.trim() }), "failed");
        const fresh = { ...stash, order: 2 };
        const ack = yield* hold(c, c.run(c.x, fresh), 4);
        c.host.dispose();
        assert.strictEqual(yield* ack(), "uncertain");
        assert.strictEqual(c.results.length, 1);
        const next = yield* c.open;
        assert.strictEqual(yield* next.run(c.x, fresh), "delivered");
        assert.strictEqual(yield* next.run(c.x, read), "delivered");
        assert.isNull(next.lastRead().draft);
        assert.strictEqual(next.lastRead().stash.length, 1);
        assert.strictEqual(next.lastRead().stash[0]?.text, draft.text);
        assert.strictEqual(c.counts.effects, 2);
      }),
    ),
  );
});
