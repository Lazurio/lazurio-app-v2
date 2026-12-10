// @effect-diagnostics-next-line nodeBuiltinImport:off - SHA-1 for RFC 6455 Sec-WebSocket-Accept validation.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - HTTP/1.1 framing over an explicit CONNECT+TLS tunnel without global fetch.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import type { ProxyEndpoint } from "@lazurio/app-contracts/tailnet/v1";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { nameText } from "./ShellNames.ts";

// Helper-backed tailnet transport for Native Chat: routes all hops strictly through
// helpers/tailnet's loopback HTTP CONNECT proxy with per-start Basic auth, TLS hostname
// verification ON, zero cookies, zero Origin, redirects refused, and zero direct/DNS fallback.

export const PAIRING_PATH = "/.lazurio/native/chat/pairing";
export const TOKEN_EXCHANGE_PATH = "/oauth/token";
export const WS_TICKET_RPC_PATH = "/api/auth/websocket-ticket/rpc";
export const WS_TICKET_MEDIA_PATH = "/api/auth/websocket-ticket/media";
export const CLIENT_REVOKE_PATH = "/api/auth/clients/revoke";
export const SHELL_SNAPSHOT_PATH = "/api/orchestration/shell";
export const WS_PATH = "/ws";
export const WS_VOICE_PATH = "/ws/voice";
export const SUPPORTED_GATEWAY_VERSION = 1;
const GATEWAY_REFUSAL_HEADER = "x-lazurio-refusal";
const GATEWAY_ERROR_CODE_PATTERN = /^[a-z0-9_-]{1,64}$/u;
const GATEWAY_PROOF_CLOCK_ERROR_CODE = "gateway_proof_clock";
const GATEWAY_PROOF_INVALID_ERROR_CODE = "gateway_proof_invalid";
const MAX_WS_ERROR_BODY_BYTES = 4096;
export const ORCHESTRATION_PROTOCOL_HEADER = "x-t3-orchestration-protocol";
export const ORCHESTRATION_PROTOCOL_VERSION = "2";
export const WS_RPC_GET_OLDER_SETTLED_THREADS = "orchestration.getOlderSettledThreads";
export const WS_RPC_SEARCH_THREADS = "orchestration.searchThreads";
export const WS_RPC_GET_THREAD_TITLES = "orchestration.getThreadTitles";
export const WS_RPC_GET_THREAD_FAMILY = "orchestration.getThreadFamily";
export const WS_RPC_PAGE_LIMIT = 50;
export const MAX_THREAD_FAMILY_LOOKUPS = 10;
export const THREAD_SEARCH_MIN_LENGTH = 2;
export const THREAD_SEARCH_MAX_LENGTH = 200;
const MAX_SHELL_SNAPSHOT_BODY_BYTES = 4 * 1024 * 1024;

export const TOKEN_EXCHANGE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:token-exchange";
export const BOOTSTRAP_TOKEN_TYPE = "urn:t3:params:oauth:token-type:environment-bootstrap";
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

// Maximum allowed Chat session lifetime (8-hour Auth renewal-session ceiling) and lease ceiling.
export const MAX_CHAT_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT = Duration.seconds(15);
const MAX_CONNECT_HEADER_BYTES = 16 * 1024;
const MAX_HTTP_BODY_BYTES = 1024 * 1024;
const RESPONSE_BODY_EXCEEDED_DETAIL = "response body exceeded limit";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const ENVIRONMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const UTC_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|\+00:00)$/u;

export const EnvironmentChatTargetSchema = Schema.Struct({
  environmentId: Schema.String,
  chatOrigin: Schema.String,
});
export type EnvironmentChatTarget = typeof EnvironmentChatTargetSchema.Type;

interface ValidatedEnvironmentTarget {
  readonly environmentId: string;
  readonly chatOrigin: string;
  readonly chatHost: string;
}

export const PersistedDpopJwkSchema = Schema.Struct({
  kty: Schema.Literal("EC"),
  crv: Schema.Literal("P-256"),
  x: Schema.String,
  y: Schema.String,
  d: Schema.String,
});
export type PersistedDpopJwk = typeof PersistedDpopJwkSchema.Type;

const DpopPublicJwkSchema = Schema.Struct({
  kty: Schema.Literal("EC"),
  crv: Schema.Literal("P-256"),
  x: Schema.String,
  y: Schema.String,
});
type DpopPublicJwk = typeof DpopPublicJwkSchema.Type;

const DpopHeaderSchema = Schema.Struct({
  typ: Schema.Literal("dpop+jwt"),
  alg: Schema.Literal("ES256"),
  jwk: DpopPublicJwkSchema,
});
const encodeDpopHeader = Schema.encodeOption(Schema.fromJsonString(DpopHeaderSchema));

const DpopPayloadSchema = Schema.Struct({
  jti: Schema.String,
  htm: Schema.String,
  htu: Schema.String,
  iat: Schema.Number,
  ath: Schema.optional(Schema.String),
});
const encodeDpopPayload = Schema.encodeOption(Schema.fromJsonString(DpopPayloadSchema));

// RFC 7638 canonical key order for EC P-256 thumbprint: crv, kty, x, y.
const DpopThumbprintInputSchema = Schema.Struct({
  crv: Schema.Literal("P-256"),
  kty: Schema.Literal("EC"),
  x: Schema.String,
  y: Schema.String,
});
const encodeThumbprintInput = Schema.encodeOption(Schema.fromJsonString(DpopThumbprintInputSchema));

const encodePersistedDpopJwk = Schema.encodeOption(Schema.fromJsonString(PersistedDpopJwkSchema));
const decodePersistedDpopJwk = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedDpopJwkSchema),
);

// Merged gateway answer (`POST /.lazurio/native/chat/pairing`).
const PairingAnswerSchema = Schema.Struct({
  kind: Schema.Literal("native-chat-pairing"),
  credential: Schema.String,
  expiresAt: Schema.String,
  leaseExpiresAt: Schema.String,
  sessionExpiresAt: Schema.String,
  gateway: Schema.optional(Schema.Unknown),
});
const decodePairingAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(PairingAnswerSchema));

const GatewayDescriptorSchema = Schema.Struct({
  version: Schema.Literal(SUPPORTED_GATEWAY_VERSION),
});
const decodeGatewayDescriptor = Schema.decodeUnknownOption(GatewayDescriptorSchema);

const GatewayErrorBodySchema = Schema.Struct({
  error: Schema.String,
});
const decodeGatewayErrorBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(GatewayErrorBodySchema),
);

export const parseGatewayErrorCode = (
  body: string,
  refusalHeader?: string | ReadonlyArray<string>,
): string | undefined => {
  const rawHeader = Array.isArray(refusalHeader) ? refusalHeader[0] : refusalHeader;
  if (typeof rawHeader === "string" && GATEWAY_ERROR_CODE_PATTERN.test(rawHeader.trim())) {
    return rawHeader.trim();
  }
  const decoded = decodeGatewayErrorBody(body);
  if (Option.isSome(decoded) && GATEWAY_ERROR_CODE_PATTERN.test(decoded.value.error)) {
    return decoded.value.error;
  }
  return undefined;
};

export const isGatewayClockSkewErrorCode = (code: string | undefined): boolean =>
  code === GATEWAY_PROOF_CLOCK_ERROR_CODE;

export const isGatewayProofInvalidErrorCode = (code: string | undefined): boolean =>
  code === GATEWAY_PROOF_INVALID_ERROR_CODE;

// Merged T3 OAuth token-exchange answer (`POST /oauth/token`).
const DpopTokenExchangeResponseSchema = Schema.Struct({
  access_token: Schema.String,
  issued_token_type: Schema.Literal(ACCESS_TOKEN_TYPE),
  token_type: Schema.Literal("DPoP"),
  expires_in: Schema.Number,
  scope: Schema.String,
});
const decodeDpopTokenExchangeResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(DpopTokenExchangeResponseSchema),
);

// Merged T3 WebSocket ticket answer (`POST /api/auth/websocket-ticket/rpc`).
const WsTicketResponseSchema = Schema.Struct({
  ticket: Schema.String,
  expiresAt: Schema.String,
});
const decodeWsTicketResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(WsTicketResponseSchema),
);

// Merged T3 client-session revocation (`POST /api/auth/clients/revoke`).
const RevokeClientRequestBodySchema = Schema.Struct({
  sessionId: Schema.String,
});
const encodeRevokeClientRequestBody = Schema.encodeOption(
  Schema.fromJsonString(RevokeClientRequestBodySchema),
);
const RevokeClientResponseSchema = Schema.Struct({
  revoked: Schema.Boolean,
});
const decodeRevokeClientResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(RevokeClientResponseSchema),
);

// Merged T3 orchestration shell snapshot (`GET /api/orchestration/shell`) and bounded WS RPC
// thread paging/search payloads: decoded per-entry via Schema so extra fields or a single
// unrecognized record never break the thread list.
const ShellOlderSettledCountSchema = Schema.Struct({
  projectId: Schema.String,
  count: Schema.Number,
});
const ShellOlderSettledSchema = Schema.Struct({
  before: Schema.String,
  counts: Schema.Array(ShellOlderSettledCountSchema),
});
const ShellSnapshotEnvelopeSchema = Schema.Struct({
  threads: Schema.Array(Schema.Unknown),
  olderSettled: Schema.optional(Schema.NullOr(ShellOlderSettledSchema)),
});
const ShellThreadEntrySchema = Schema.Struct({
  id: Schema.String,
  title: Schema.optional(Schema.NullOr(Schema.String)),
  archivedAt: Schema.optional(Schema.NullOr(Schema.String)),
  deletedAt: Schema.optional(Schema.NullOr(Schema.String)),
  updatedAt: Schema.optional(Schema.NullOr(Schema.String)),
  settledAt: Schema.optional(Schema.NullOr(Schema.String)),
  lineage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        parentThreadId: Schema.optional(Schema.NullOr(Schema.String)),
        relationshipToParent: Schema.optional(Schema.NullOr(Schema.String)),
        sideChat: Schema.optional(Schema.NullOr(Schema.Boolean)),
        workflowStep: Schema.optional(Schema.NullOr(Schema.Boolean)),
      }),
    ),
  ),
});
const OlderSettledPageEnvelopeSchema = Schema.Struct({
  threads: Schema.Array(Schema.Unknown),
  counts: Schema.optional(Schema.Array(ShellOlderSettledCountSchema)),
});
const SearchThreadsMatchSchema = Schema.Struct({
  threadId: Schema.String,
});
const SearchThreadsResultEnvelopeSchema = Schema.Struct({
  matches: Schema.Array(Schema.Unknown),
  threads: Schema.optional(Schema.Array(Schema.Unknown)),
});
const ThreadTitlesResultSchema = Schema.Record(Schema.String, Schema.String);
const ThreadFamilyEnvelopeSchema = Schema.Struct({
  threads: Schema.Array(Schema.Unknown),
});
const WsRpcRequestEnvelopeSchema = Schema.TaggedStruct("Request", {
  id: Schema.String,
  tag: Schema.String,
  payload: Schema.Unknown,
  headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
});
const WsRpcExitCauseEntrySchema = Schema.Struct({
  _tag: Schema.String,
  error: Schema.optional(Schema.Unknown),
});
const WsRpcAuthErrorShapeSchema = Schema.Struct({
  _tag: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Number),
  code: Schema.optional(Schema.String),
});
const WsRpcExitEnvelopeSchema = Schema.TaggedStruct("Exit", {
  requestId: Schema.Union([Schema.String, Schema.Number]),
  exit: Schema.Struct({
    _tag: Schema.Literals(["Success", "Failure"]),
    value: Schema.optional(Schema.Unknown),
    cause: Schema.optional(Schema.Array(Schema.Unknown)),
  }),
});

const decodeShellSnapshotEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(ShellSnapshotEnvelopeSchema),
);
const decodeShellThreadEntry = Schema.decodeUnknownOption(ShellThreadEntrySchema);
const decodeOlderSettledPageEnvelope = Schema.decodeUnknownOption(OlderSettledPageEnvelopeSchema);
const decodeSearchThreadsMatch = Schema.decodeUnknownOption(SearchThreadsMatchSchema);
const decodeSearchThreadsResultEnvelope = Schema.decodeUnknownOption(
  SearchThreadsResultEnvelopeSchema,
);
const decodeThreadTitlesResult = Schema.decodeUnknownOption(ThreadTitlesResultSchema);
const decodeThreadFamilyEnvelope = Schema.decodeUnknownOption(ThreadFamilyEnvelopeSchema);
const encodeWsRpcRequestJson = Schema.encodeUnknownOption(
  Schema.fromJsonString(WsRpcRequestEnvelopeSchema),
);
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeWsRpcExitEnvelope = Schema.decodeUnknownOption(WsRpcExitEnvelopeSchema);
const decodeWsRpcExitCauseEntry = Schema.decodeUnknownOption(WsRpcExitCauseEntrySchema);
const decodeWsRpcAuthErrorShape = Schema.decodeUnknownOption(WsRpcAuthErrorShapeSchema);

export interface NativeChatThreadSummary {
  readonly threadId: string;
  readonly title: string;
  readonly updatedAt?: string;
  readonly settledAt?: string;
}

export interface NativeChatOlderSettledCursor {
  readonly settledAt: string;
  readonly threadId?: string;
}

interface NativeChatThreadListResult {
  readonly threads: ReadonlyArray<NativeChatThreadSummary>;
  readonly olderSettled?: {
    readonly before: string;
    readonly count: number;
  };
  // True when both full and compact HTTP snapshots exceeded the 4 MiB body cap.
  readonly snapshotTruncated?: boolean;
}

export interface NativeChatOlderSettledPage {
  readonly threads: ReadonlyArray<NativeChatThreadSummary>;
  readonly remainingCount?: number;
  readonly nextCursor?: NativeChatOlderSettledCursor;
  readonly needsCountRead: boolean;
}

interface NativeChatSearchThreadsResponse {
  readonly serverThreads: ReadonlyArray<NativeChatThreadSummary>;
  readonly matchedThreads: ReadonlyArray<NativeChatThreadSummary>;
  readonly unresolvedMatchIds: ReadonlyArray<string>;
}

export interface WsRpcExitFrame {
  readonly requestId: string;
  readonly outcome:
    | { readonly _tag: "Success"; readonly value: unknown }
    | { readonly _tag: "Failure"; readonly authStatus?: 401 | 403 | 409 };
}

const validIsoTimestamp = (raw: string | null | undefined): string | undefined => {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
};

const sumOlderSettledCounts = (
  counts: ReadonlyArray<{ readonly count: number }> | undefined,
): number => {
  if (counts === undefined) return 0;
  let total = 0;
  for (const entry of counts) {
    if (Number.isFinite(entry.count) && entry.count > 0) {
      total += Math.floor(entry.count);
    }
  }
  return total;
};

const extractListedShellThreads = (
  rawThreads: ReadonlyArray<unknown>,
  options: { readonly preserveOrder?: boolean } = {},
): {
  readonly threads: ReadonlyArray<NativeChatThreadSummary>;
  readonly lastRawCursor?: NativeChatOlderSettledCursor;
} => {
  const seen = new Set<string>();
  const collected: Array<{
    readonly threadId: string;
    readonly title: string;
    readonly updatedAt?: string;
    readonly settledAt?: string;
    readonly updatedMs: number;
    readonly order: number;
  }> = [];
  let lastRawCursor: NativeChatOlderSettledCursor | undefined;

  for (const [index, raw] of rawThreads.entries()) {
    const entry = decodeShellThreadEntry(raw);
    if (Option.isNone(entry)) continue;
    const thread = entry.value;
    const threadId = thread.id.trim();
    const settledAt = validIsoTimestamp(thread.settledAt);
    if (threadId !== "" && settledAt !== undefined) {
      lastRawCursor = { settledAt, threadId };
    }
    if (threadId === "" || seen.has(threadId)) continue;
    if (thread.deletedAt !== undefined && thread.deletedAt !== null) continue;
    if (thread.archivedAt !== undefined && thread.archivedAt !== null) continue;
    // Match OrchestrationV2 isListedThreadLineage: keep user forks, hide subagents/side-chats/workflow steps.
    if (
      thread.lineage !== undefined &&
      thread.lineage !== null &&
      (thread.lineage.relationshipToParent === "subagent" ||
        thread.lineage.sideChat === true ||
        thread.lineage.workflowStep === true)
    ) {
      continue;
    }
    seen.add(threadId);
    const updatedAt = validIsoTimestamp(thread.updatedAt) ?? settledAt;
    const updatedMs = updatedAt !== undefined ? Date.parse(updatedAt) : Number.NaN;
    collected.push({
      threadId,
      title: nameText(thread.title) ?? "",
      ...(updatedAt === undefined ? {} : { updatedAt }),
      ...(settledAt === undefined ? {} : { settledAt }),
      updatedMs: Number.isFinite(updatedMs) ? updatedMs : Number.NEGATIVE_INFINITY,
      order: index,
    });
  }
  if (options.preserveOrder !== true) {
    collected.sort((a, b) =>
      a.updatedMs === b.updatedMs ? a.order - b.order : b.updatedMs - a.updatedMs,
    );
  }
  const threads: Array<NativeChatThreadSummary> = [];
  for (const { threadId, title, updatedAt, settledAt } of collected) {
    if (updatedAt !== undefined && settledAt !== undefined) {
      threads.push({ threadId, title, updatedAt, settledAt });
    } else if (updatedAt !== undefined) {
      threads.push({ threadId, title, updatedAt });
    } else if (settledAt !== undefined) {
      threads.push({ threadId, title, settledAt });
    } else {
      threads.push({ threadId, title });
    }
  }
  return {
    threads,
    ...(lastRawCursor === undefined ? {} : { lastRawCursor }),
  };
};

const parseShellSnapshotResult = (body: string): Option.Option<NativeChatThreadListResult> => {
  const envelope = decodeShellSnapshotEnvelope(body);
  if (Option.isNone(envelope)) return Option.none();
  const { threads } = extractListedShellThreads(envelope.value.threads);
  const rawOlder = envelope.value.olderSettled;
  const olderBefore =
    rawOlder !== undefined && rawOlder !== null ? validIsoTimestamp(rawOlder.before) : undefined;
  const olderCount =
    rawOlder !== undefined && rawOlder !== null ? sumOlderSettledCounts(rawOlder.counts) : 0;
  return Option.some({
    threads,
    ...(olderBefore !== undefined && olderCount > 0
      ? { olderSettled: { before: olderBefore, count: olderCount } }
      : {}),
  });
};

export const encodeOlderSettledThreadsRpcRequest = (
  requestId: string,
  before: NativeChatOlderSettledCursor,
  limit: number = WS_RPC_PAGE_LIMIT,
): Option.Option<string> => {
  const boundedLimit = Math.max(0, Math.min(WS_RPC_PAGE_LIMIT, Math.floor(limit)));
  return encodeWsRpcRequestJson({
    _tag: "Request",
    id: requestId,
    tag: WS_RPC_GET_OLDER_SETTLED_THREADS,
    payload: {
      before: {
        settledAt: before.settledAt,
        ...(before.threadId === undefined ? {} : { threadId: before.threadId }),
      },
      limit: boundedLimit,
    },
    headers: [],
  });
};

export const encodeSearchThreadsRpcRequest = (
  requestId: string,
  query: string,
  options: {
    readonly olderSettledBefore?: string;
    readonly includeActiveTitles?: boolean;
    readonly limit?: number;
  } = {},
): Option.Option<string> => {
  const trimmed = query.trim().slice(0, THREAD_SEARCH_MAX_LENGTH);
  if (trimmed.length < THREAD_SEARCH_MIN_LENGTH) return Option.none();
  const boundedLimit = Math.max(
    1,
    Math.min(WS_RPC_PAGE_LIMIT, Math.floor(options.limit ?? WS_RPC_PAGE_LIMIT)),
  );
  return encodeWsRpcRequestJson({
    _tag: "Request",
    id: requestId,
    tag: WS_RPC_SEARCH_THREADS,
    payload: {
      query: trimmed,
      limit: boundedLimit,
      ...(options.olderSettledBefore === undefined
        ? {}
        : { olderSettledBefore: options.olderSettledBefore }),
      ...(options.includeActiveTitles === true ? { includeActiveTitles: true } : {}),
    },
    headers: [],
  });
};

export const encodeGetThreadTitlesRpcRequest = (
  requestId: string,
  threadIds: ReadonlyArray<string>,
): Option.Option<string> => {
  const uniqueIds: Array<string> = [];
  const seen = new Set<string>();
  for (const rawId of threadIds) {
    const trimmed = rawId.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniqueIds.push(trimmed);
    if (uniqueIds.length >= WS_RPC_PAGE_LIMIT) break;
  }
  if (uniqueIds.length === 0) return Option.none();
  return encodeWsRpcRequestJson({
    _tag: "Request",
    id: requestId,
    tag: WS_RPC_GET_THREAD_TITLES,
    payload: { threadIds: uniqueIds },
    headers: [],
  });
};

export const encodeGetThreadFamilyRpcRequest = (
  requestId: string,
  threadId: string,
): Option.Option<string> => {
  const trimmed = threadId.trim();
  if (trimmed === "") return Option.none();
  return encodeWsRpcRequestJson({
    _tag: "Request",
    id: requestId,
    tag: WS_RPC_GET_THREAD_FAMILY,
    payload: { threadId: trimmed },
    headers: [],
  });
};

const extractRpcAuthRefusalStatus = (
  cause: ReadonlyArray<unknown> | undefined,
): 401 | 403 | 409 | undefined => {
  if (cause === undefined) return undefined;
  for (const item of cause) {
    const decodedEntry = decodeWsRpcExitCauseEntry(item);
    if (Option.isNone(decodedEntry) || decodedEntry.value._tag !== "Fail") continue;
    const errorShape = decodeWsRpcAuthErrorShape(decodedEntry.value.error);
    if (Option.isNone(errorShape)) continue;
    const { _tag, status, code } = errorShape.value;
    if (status === 401 || status === 403 || status === 409) return status;
    if (_tag === "EnvironmentAuthorizationError") return 403;
    if (code === "unauthorized" || code === "unauthenticated") return 401;
    if (code === "forbidden" || code === "scope_required") return 403;
    if (code === "conflict") return 409;
  }
  return undefined;
};

export const decodeWsRpcExitFrames = (rawFrame: string): ReadonlyArray<WsRpcExitFrame> => {
  const parsed = decodeUnknownJson(rawFrame);
  if (Option.isNone(parsed)) return [];
  const items = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
  const results: Array<WsRpcExitFrame> = [];
  for (const item of items) {
    const exitMsg = decodeWsRpcExitEnvelope(item);
    if (Option.isNone(exitMsg)) continue;
    const requestId = String(exitMsg.value.requestId);
    if (exitMsg.value.exit._tag === "Success") {
      results.push({
        requestId,
        outcome: { _tag: "Success", value: exitMsg.value.exit.value },
      });
    } else {
      const authStatus = extractRpcAuthRefusalStatus(exitMsg.value.exit.cause);
      results.push({
        requestId,
        outcome: {
          _tag: "Failure",
          ...(authStatus === undefined ? {} : { authStatus }),
        },
      });
    }
  }
  return results;
};

export const parseOlderSettledThreadsPage = (
  value: unknown,
  requestedLimit: number = WS_RPC_PAGE_LIMIT,
): Option.Option<NativeChatOlderSettledPage> => {
  const envelope = decodeOlderSettledPageEnvelope(value);
  if (Option.isNone(envelope)) return Option.none();
  const rawCount = envelope.value.threads.length;
  const { threads, lastRawCursor } = extractListedShellThreads(envelope.value.threads, {
    preserveOrder: true,
  });
  const hasExplicitCounts = envelope.value.counts !== undefined && envelope.value.counts.length > 0;
  const explicitRemaining = hasExplicitCounts
    ? sumOlderSettledCounts(envelope.value.counts)
    : undefined;
  const boundedLimit = Math.max(1, Math.min(WS_RPC_PAGE_LIMIT, Math.floor(requestedLimit)));
  const hasMore =
    lastRawCursor !== undefined &&
    (explicitRemaining !== undefined
      ? rawCount > 0 && explicitRemaining > 0
      : rawCount >= boundedLimit);
  return Option.some({
    threads,
    ...(explicitRemaining !== undefined ? { remainingCount: explicitRemaining } : {}),
    ...(hasMore ? { nextCursor: lastRawCursor } : {}),
    needsCountRead: hasMore && explicitRemaining === undefined,
  });
};

export const parseOlderSettledThreadsCount = (value: unknown): Option.Option<number> => {
  const envelope = decodeOlderSettledPageEnvelope(value);
  if (Option.isNone(envelope)) return Option.none();
  return Option.some(sumOlderSettledCounts(envelope.value.counts));
};

export const parseThreadTitlesResult = (
  value: unknown,
): Option.Option<ReadonlyMap<string, string>> => {
  const decoded = decodeThreadTitlesResult(value);
  if (Option.isNone(decoded)) return Option.none();
  const titles = new Map<string, string>();
  for (const [rawId, rawTitle] of Object.entries(decoded.value)) {
    const threadId = rawId.trim();
    if (threadId === "") continue;
    titles.set(threadId, nameText(rawTitle) ?? "");
  }
  return Option.some(titles);
};

export const parseThreadFamilyResult = (
  value: unknown,
): Option.Option<ReadonlyArray<NativeChatThreadSummary>> => {
  const envelope = decodeThreadFamilyEnvelope(value);
  if (Option.isNone(envelope)) return Option.none();
  return Option.some(
    extractListedShellThreads(envelope.value.threads, { preserveOrder: true }).threads,
  );
};

const normalizeSearchText = (value: string): string =>
  value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();

const scoreLocalTitleMatch = (
  normalizedTitle: string,
  normalizedQuery: string,
  tokens: ReadonlyArray<string>,
): number | undefined => {
  if (normalizedTitle === "") return undefined;
  for (const token of tokens) {
    if (!normalizedTitle.includes(token)) return undefined;
  }
  if (normalizedTitle === normalizedQuery) return 0;
  if (normalizedTitle.startsWith(normalizedQuery)) return 1;
  const words = normalizedTitle.split(/[\s/_-]+/u);
  if (tokens.every((token) => words.some((word) => word.startsWith(token)))) return 2;
  return 3;
};

export const matchLocalThreadTitles = (
  threads: ReadonlyArray<NativeChatThreadSummary>,
  query: string,
  limit: number = WS_RPC_PAGE_LIMIT,
): ReadonlyArray<NativeChatThreadSummary> => {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery === "") return [];
  const tokens = normalizedQuery.split(/\s+/u).filter((token) => token.length > 0);
  if (tokens.length === 0) return [];
  const boundedLimit = Math.max(1, Math.min(WS_RPC_PAGE_LIMIT, Math.floor(limit)));
  const scored: Array<{
    readonly thread: NativeChatThreadSummary;
    readonly score: number;
    readonly updatedMs: number;
    readonly order: number;
  }> = [];
  for (const [index, thread] of threads.entries()) {
    const score = scoreLocalTitleMatch(normalizeSearchText(thread.title), normalizedQuery, tokens);
    if (score === undefined) continue;
    const parsedMs = thread.updatedAt !== undefined ? Date.parse(thread.updatedAt) : Number.NaN;
    scored.push({
      thread,
      score,
      updatedMs: Number.isFinite(parsedMs) ? parsedMs : Number.NEGATIVE_INFINITY,
      order: index,
    });
  }
  scored.sort((a, b) =>
    a.score !== b.score
      ? a.score - b.score
      : a.updatedMs !== b.updatedMs
        ? b.updatedMs - a.updatedMs
        : a.order - b.order,
  );
  const results: Array<NativeChatThreadSummary> = [];
  for (const entry of scored) {
    results.push(entry.thread);
    if (results.length >= boundedLimit) break;
  }
  return results;
};

export const parseSearchThreadsResponse = (
  value: unknown,
  knownThreads: ReadonlyArray<NativeChatThreadSummary> = [],
): Option.Option<NativeChatSearchThreadsResponse> => {
  const envelope = decodeSearchThreadsResultEnvelope(value);
  if (Option.isNone(envelope)) return Option.none();
  const serverThreads =
    envelope.value.threads === undefined
      ? []
      : extractListedShellThreads(envelope.value.threads, { preserveOrder: true }).threads;
  const byId = new Map<string, NativeChatThreadSummary>();
  for (const entry of serverThreads) {
    byId.set(entry.threadId, entry);
  }
  const knownById = new Map<string, NativeChatThreadSummary>();
  for (const entry of knownThreads) {
    knownById.set(entry.threadId, entry);
  }

  const matchedThreads: Array<NativeChatThreadSummary> = [];
  const unresolvedMatchIds: Array<string> = [];
  const seen = new Set<string>();
  for (const rawMatch of envelope.value.matches) {
    const match = decodeSearchThreadsMatch(rawMatch);
    if (Option.isNone(match)) continue;
    const threadId = match.value.threadId.trim();
    if (threadId === "" || seen.has(threadId)) continue;
    seen.add(threadId);
    const resolved = byId.get(threadId) ?? knownById.get(threadId);
    if (resolved !== undefined) {
      matchedThreads.push(resolved);
    } else if (unresolvedMatchIds.length < WS_RPC_PAGE_LIMIT) {
      unresolvedMatchIds.push(threadId);
    }
  }
  return Option.some({ serverThreads, matchedThreads, unresolvedMatchIds });
};

export const combineSearchThreadsResults = (input: {
  readonly localMatches: ReadonlyArray<NativeChatThreadSummary>;
  readonly response: NativeChatSearchThreadsResponse;
  readonly resolvedTitles?: Option.Option<ReadonlyMap<string, string>>;
  readonly resolvedShells?: ReadonlyMap<string, NativeChatThreadSummary>;
  readonly limit?: number;
}): ReadonlyArray<NativeChatThreadSummary> => {
  const boundedLimit = Math.max(
    1,
    Math.min(WS_RPC_PAGE_LIMIT, Math.floor(input.limit ?? WS_RPC_PAGE_LIMIT)),
  );
  const combined: Array<NativeChatThreadSummary> = [];
  const seen = new Set<string>();
  const append = (entry: NativeChatThreadSummary): boolean => {
    if (seen.has(entry.threadId)) return false;
    seen.add(entry.threadId);
    combined.push(entry);
    return combined.length >= boundedLimit;
  };
  for (const entry of input.localMatches) {
    if (append(entry)) return combined;
  }
  for (const entry of input.response.serverThreads) {
    if (append(entry)) return combined;
  }
  for (const entry of input.response.matchedThreads) {
    if (append(entry)) return combined;
  }
  const resolvedTitles = input.resolvedTitles ?? Option.none();
  const resolvedShells = input.resolvedShells;
  for (const threadId of input.response.unresolvedMatchIds) {
    const shell = resolvedShells?.get(threadId);
    if (shell !== undefined) {
      if (append(shell)) return combined;
      continue;
    }
    if (Option.isSome(resolvedTitles)) {
      const title = resolvedTitles.value.get(threadId);
      if (title === undefined) continue;
      if (append({ threadId, title })) return combined;
    } else if (append({ threadId, title: "" })) {
      return combined;
    }
  }
  return combined;
};

// Strips credentials, query strings and fragments so short-lived WS tickets or DPoP query
// parameters never appear in logs, errors or diagnostics.
export const redactUrl = (rawUrl: string): string => {
  const parsed = URL.parse(rawUrl);
  if (parsed !== null) {
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  }
  const withoutQueryOrFragment = rawUrl.split(/[?#]/u)[0] ?? "";
  return withoutQueryOrFragment.replace(/\/\/[^/@\s]+@/gu, "//");
};

const sanitizeDetail = (detail: string): string =>
  detail.replace(/(?:https?|wss?):\/\/[^\s"'<>]+/giu, (match) => redactUrl(match));

export class NativeChatTransportError extends Schema.TaggedError<NativeChatTransportError>()(
  "NativeChatTransportError",
  {
    reason: Schema.Literals([
      "invalid-target",
      "no-tailnet-proxy",
      "proxy-auth-failed",
      "proxy-connect-failed",
      "proxy-unavailable",
      "tls-failed",
      "redirect-refused",
      "http-status",
      "unsupported-gateway",
      "invalid-response",
      "websocket-upgrade-refused",
      "websocket-closed",
      "websocket-protocol",
      "key-destroyed",
      "timeout",
    ]),
    url: Schema.optional(Schema.String),
    status: Schema.optional(Schema.Number),
    errorCode: Schema.optional(Schema.String),
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    const url = this.url === undefined ? "" : ` [${redactUrl(this.url)}]`;
    const detail = this.detail === undefined ? "" : `: ${sanitizeDetail(this.detail)}`;
    return `native chat transport: ${this.reason}${status}${url}${detail}`;
  }
}

export interface PairingCredential {
  readonly environmentId: string;
  readonly chatOrigin: string;
  readonly credential: Redacted.Redacted<string>;
  readonly expiresAtMs: number;
  readonly leaseExpiresAtMs: number;
  readonly sessionExpiresAtMs: number;
}

export interface DpopAccessGrant {
  readonly accessToken: Redacted.Redacted<string>;
  readonly accessTokenExpiresAtMs: number;
  readonly scope: string;
}

export interface WebSocketTicket {
  readonly ticket: Redacted.Redacted<string>;
  readonly expiresAtMs: number;
}

export type WebSocketTicketUse = "rpc" | "media";
export type NativeChatWebSocketPayload = string | Uint8Array;

export interface AuthenticatedHttpRequest {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly pathWithQuery: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly timeout?: Duration.Input;
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
}

export interface AuthenticatedHttpResponse {
  readonly status: number;
  readonly contentType: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly gatewayErrorCode?: string;
}

export interface NativeChatWebSocketClose {
  readonly code: number;
  readonly reason: string;
}

export interface NativeChatWebSocket {
  readonly redactedUrl: string;
  readonly send: (
    payload: NativeChatWebSocketPayload,
  ) => Effect.Effect<void, NativeChatTransportError>;
  readonly messages: Stream.Stream<string>;
  readonly frames: Stream.Stream<NativeChatWebSocketPayload>;
  readonly close: (code?: number, reason?: string) => Effect.Effect<void>;
  readonly awaitClose: Effect.Effect<NativeChatWebSocketClose>;
}

export interface ClientExchangeMetadata {
  readonly label?: string;
  readonly deviceType?: "desktop" | "mobile" | "tablet" | "bot" | "unknown";
  readonly os?: string;
}

interface DpopProofRequest {
  readonly method: string;
  readonly url: string;
  readonly nowMs: number;
  readonly accessToken?: Redacted.Redacted<string>;
}

export interface DpopKeyPair {
  readonly thumbprint: string;
  readonly publicJwk: DpopPublicJwk;
  readonly signProof: (
    request: DpopProofRequest,
  ) => Effect.Effect<string, NativeChatTransportError>;
  readonly exportPrivateJwk: () => Effect.Effect<PersistedDpopJwk, NativeChatTransportError>;
  readonly destroy: () => void;
  readonly isDestroyed: () => boolean;
}

const randomBase64Url = (byteLength: number): string =>
  Base64Url.encode(crypto.getRandomValues(new Uint8Array(byteLength)));

const sha256Base64Url = (text: string) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).pipe(
    Effect.map((digest) => Base64Url.encode(new Uint8Array(digest))),
  );

const parseUtcTimestampMs = (raw: string): number | undefined => {
  if (!UTC_ISO_PATTERN.test(raw)) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
};

const makeDpopKeyPairHandle = Effect.fn("NativeChatTransport.makeDpopKeyPairHandle")(function* (
  signingKey: CryptoKey,
  privateJwk: PersistedDpopJwk,
) {
  const publicJwk: DpopPublicJwk = {
    kty: privateJwk.kty,
    crv: privateJwk.crv,
    x: privateJwk.x,
    y: privateJwk.y,
  };
  const thumbprintJson = encodeThumbprintInput({
    crv: publicJwk.crv,
    kty: publicJwk.kty,
    x: publicJwk.x,
    y: publicJwk.y,
  });
  if (Option.isNone(thumbprintJson)) {
    return yield* new NativeChatTransportError({
      reason: "invalid-response",
      detail: "failed to encode DPoP JWK thumbprint",
    });
  }
  const thumbprint = yield* sha256Base64Url(thumbprintJson.value);
  const encodedPrivate = encodePersistedDpopJwk(privateJwk);
  if (Option.isNone(encodedPrivate)) {
    return yield* new NativeChatTransportError({
      reason: "invalid-response",
      detail: "failed to encode DPoP private key",
    });
  }
  // Keep raw private JWK bytes in a zeroable buffer so destroy() wipes the secret material.
  const privateBytes = new TextEncoder().encode(encodedPrivate.value);
  let activeKey: CryptoKey | undefined = signingKey;
  let destroyed = false;

  const signProof = Effect.fn("NativeChatTransport.signProof")(function* (
    request: DpopProofRequest,
  ) {
    if (destroyed || activeKey === undefined) {
      return yield* new NativeChatTransportError({ reason: "key-destroyed" });
    }
    const headerJson = encodeDpopHeader({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk });
    const ath =
      request.accessToken === undefined
        ? undefined
        : yield* sha256Base64Url(Redacted.value(request.accessToken));
    const payloadJson = encodeDpopPayload({
      jti: randomBase64Url(16),
      htm: request.method.toUpperCase(),
      htu: redactUrl(request.url),
      iat: Math.floor(request.nowMs / 1000),
      ...(ath === undefined ? {} : { ath }),
    });
    if (Option.isNone(headerJson) || Option.isNone(payloadJson)) {
      return yield* new NativeChatTransportError({
        reason: "invalid-response",
        detail: "failed to encode DPoP proof",
      });
    }
    const signingInput = `${Base64Url.encode(headerJson.value)}.${Base64Url.encode(payloadJson.value)}`;
    const key = activeKey;
    const signature = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          new TextEncoder().encode(signingInput),
        ),
      catch: () => new NativeChatTransportError({ reason: "key-destroyed" }),
    });
    return `${signingInput}.${Base64Url.encode(new Uint8Array(signature))}`;
  });

  const exportPrivateJwk = Effect.fn("NativeChatTransport.exportPrivateJwk")(function* () {
    if (destroyed) return yield* new NativeChatTransportError({ reason: "key-destroyed" });
    const decoded = decodePersistedDpopJwk(new TextDecoder().decode(privateBytes));
    if (Option.isNone(decoded)) {
      return yield* new NativeChatTransportError({ reason: "key-destroyed" });
    }
    return decoded.value;
  });

  return {
    thumbprint,
    publicJwk,
    signProof,
    exportPrivateJwk,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      activeKey = undefined;
      privateBytes.fill(0);
    },
    isDestroyed: () => destroyed,
  } satisfies DpopKeyPair;
});

export const generateDpopKeyPair = Effect.fn("NativeChatTransport.generateDpopKeyPair")(
  function* () {
    const generated = yield* Effect.tryPromise({
      try: async () => {
        const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
          "sign",
          "verify",
        ]);
        const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
        const nonExtractableKey = await crypto.subtle.importKey(
          "jwk",
          jwk,
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["sign"],
        );
        return { privateKey: nonExtractableKey, jwk };
      },
      catch: () =>
        new NativeChatTransportError({
          reason: "invalid-response",
          detail: "failed to generate ES256 DPoP keypair",
        }),
    });
    if (
      generated.jwk.kty !== "EC" ||
      generated.jwk.crv !== "P-256" ||
      typeof generated.jwk.x !== "string" ||
      typeof generated.jwk.y !== "string" ||
      typeof generated.jwk.d !== "string"
    ) {
      return yield* new NativeChatTransportError({
        reason: "invalid-response",
        detail: "generated DPoP keypair has unexpected shape",
      });
    }
    return yield* makeDpopKeyPairHandle(generated.privateKey, {
      kty: "EC",
      crv: "P-256",
      x: generated.jwk.x,
      y: generated.jwk.y,
      d: generated.jwk.d,
    });
  },
);

export const importDpopKeyPair = Effect.fn("NativeChatTransport.importDpopKeyPair")(function* (
  jwk: PersistedDpopJwk,
) {
  const signingKey = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]),
    catch: () =>
      new NativeChatTransportError({
        reason: "invalid-response",
        detail: "failed to import persisted ES256 DPoP key",
      }),
  });
  return yield* makeDpopKeyPairHandle(signingKey, jwk);
});

// Validates an explicit HTTPS t3code.*.lazurio.io origin with no credentials, port, path, query or
// hash. Never constructs an origin from an arbitrary template.
const parseChatOrigin = (
  origin: string,
): { readonly origin: string; readonly host: string } | undefined => {
  const url = URL.parse(origin);
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.origin !== origin
  ) {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".") || !host.startsWith("t3code.") || !host.endsWith(".lazurio.io")) {
    return undefined;
  }
  const labels = host.split(".");
  if (labels.length < 4 || !labels.every((label) => DNS_LABEL_PATTERN.test(label))) {
    return undefined;
  }
  return { origin: `https://${host}`, host };
};

const isLoopbackProxy = (proxy: ProxyEndpoint): boolean =>
  (proxy.host === "127.0.0.1" || proxy.host === "::1") &&
  Number.isInteger(proxy.port) &&
  proxy.port >= 1 &&
  proxy.port <= 65535;

export const validateEnvironmentTarget = Effect.fn("NativeChatTransport.validateEnvironmentTarget")(
  function* (
    target: EnvironmentChatTarget,
    proxyFor: (host: string) => Option.Option<ProxyEndpoint>,
  ) {
    if (!ENVIRONMENT_ID_PATTERN.test(target.environmentId)) {
      return yield* new NativeChatTransportError({
        reason: "invalid-target",
        detail: "environmentId is not a valid identifier",
      });
    }
    const chat = parseChatOrigin(target.chatOrigin);
    if (chat === undefined) {
      return yield* new NativeChatTransportError({
        reason: "invalid-target",
        url: redactUrl(target.chatOrigin),
        detail: "chatOrigin must be an explicit HTTPS t3code.*.lazurio.io origin",
      });
    }
    const proxy = proxyFor(chat.host);
    if (Option.isNone(proxy)) {
      return yield* new NativeChatTransportError({
        reason: "no-tailnet-proxy",
        url: chat.origin,
      });
    }
    if (!isLoopbackProxy(proxy.value)) {
      return yield* new NativeChatTransportError({
        reason: "proxy-unavailable",
        url: chat.origin,
        detail: "tailnet proxy endpoint must be loopback",
      });
    }
    return {
      environmentId: target.environmentId,
      chatOrigin: chat.origin,
      chatHost: chat.host,
    } satisfies ValidatedEnvironmentTarget;
  },
);

const proxyAuthorizationHeader = (proxy: ProxyEndpoint): string =>
  `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`, "utf8").toString("base64")}`;

// Opens a raw TCP connection strictly to the loopback helper proxy and establishes an HTTP
// CONNECT tunnel to `<targetHost>:443` with per-start Basic credentials. Zero OS DNS for target.
const openConnectTunnel = (
  proxy: ProxyEndpoint,
  targetHost: string,
  targetPort: number,
  redactedUrl: string,
  timeout: Duration.Duration,
): Effect.Effect<NodeNet.Socket, NativeChatTransportError> =>
  Effect.callback<NodeNet.Socket, NativeChatTransportError>((resume) => {
    let settled = false;
    const socket = NodeNet.connect({ host: proxy.host, port: proxy.port });
    let headerBuffer: Buffer = Buffer.alloc(0);

    const fail = (error: NativeChatTransportError) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(Effect.fail(error));
    };

    const onError = (cause: Error) => {
      fail(
        new NativeChatTransportError({
          reason: "proxy-unavailable",
          url: redactedUrl,
          detail: cause.message,
        }),
      );
    };

    const onClose = () => {
      fail(
        new NativeChatTransportError({
          reason: "proxy-unavailable",
          url: redactedUrl,
          detail: "proxy closed before CONNECT completed",
        }),
      );
    };

    const onData = (chunk: Buffer) => {
      headerBuffer = Buffer.concat([headerBuffer, chunk]);
      const headerEnd = headerBuffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (headerBuffer.length > MAX_CONNECT_HEADER_BYTES) {
          fail(
            new NativeChatTransportError({
              reason: "proxy-connect-failed",
              url: redactedUrl,
              detail: "CONNECT response headers exceeded limit",
            }),
          );
        }
        return;
      }
      const headerText = headerBuffer.subarray(0, headerEnd).toString("latin1");
      const leftover = headerBuffer.subarray(headerEnd + 4);
      const statusLine = headerText.split("\r\n")[0] ?? "";
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/u.exec(statusLine);
      const statusCode = statusMatch === null ? 0 : Number(statusMatch[1]);
      if (statusCode === 407) {
        fail(
          new NativeChatTransportError({
            reason: "proxy-auth-failed",
            status: 407,
            url: redactedUrl,
          }),
        );
        return;
      }
      if (statusCode !== 200) {
        fail(
          new NativeChatTransportError({
            reason: "proxy-connect-failed",
            status: statusCode,
            url: redactedUrl,
          }),
        );
        return;
      }
      settled = true;
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      if (leftover.length > 0) socket.unshift(leftover);
      resume(Effect.succeed(socket));
    };

    socket.on("error", onError);
    socket.on("close", onClose);
    socket.on("data", onData);
    socket.once("connect", () => {
      const authority = `${targetHost}:${targetPort}`;
      const connectRequest = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        `Proxy-Authorization: ${proxyAuthorizationHeader(proxy)}`,
        "Proxy-Connection: Keep-Alive",
        "",
        "",
      ].join("\r\n");
      socket.write(connectRequest);
    });

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
      }
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.fail(
          new NativeChatTransportError({
            reason: "timeout",
            url: redactedUrl,
            detail: "proxy CONNECT timed out",
          }),
        ),
    }),
  );

// Upgrades a CONNECT-tunneled socket to TLS with strict hostname verification ON.
const upgradeTlsOverTunnel = (
  socket: NodeNet.Socket,
  targetHost: string,
  redactedUrl: string,
  tlsCa: string | ReadonlyArray<string> | undefined,
  timeout: Duration.Duration,
): Effect.Effect<NodeTls.TLSSocket, NativeChatTransportError> =>
  Effect.callback<NodeTls.TLSSocket, NativeChatTransportError>((resume) => {
    let settled = false;
    const tlsSocket = NodeTls.connect({
      socket,
      servername: targetHost,
      rejectUnauthorized: true,
      ...(tlsCa === undefined ? {} : { ca: typeof tlsCa === "string" ? tlsCa : [...tlsCa] }),
    });

    const fail = (detail: string) => {
      if (settled) return;
      settled = true;
      tlsSocket.destroy();
      resume(
        Effect.fail(
          new NativeChatTransportError({
            reason: "tls-failed",
            url: redactedUrl,
            detail,
          }),
        ),
      );
    };

    const onError = (cause: Error) => fail(cause.message);
    const onClose = () => fail("TLS connection closed during handshake");

    tlsSocket.once("error", onError);
    tlsSocket.once("close", onClose);
    tlsSocket.once("secureConnect", () => {
      if (!tlsSocket.authorized) {
        fail(String(tlsSocket.authorizationError ?? "TLS certificate unauthorized"));
        return;
      }
      settled = true;
      tlsSocket.off("error", onError);
      tlsSocket.off("close", onClose);
      resume(Effect.succeed(tlsSocket));
    });

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        tlsSocket.destroy();
      }
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => {
        socket.destroy();
        return Effect.fail(
          new NativeChatTransportError({
            reason: "timeout",
            url: redactedUrl,
            detail: "TLS handshake timed out",
          }),
        );
      },
    }),
  );

const openProxiedTlsSocket = Effect.fn("NativeChatTransport.openProxiedTlsSocket")(function* (
  proxyFor: (host: string) => Option.Option<ProxyEndpoint>,
  targetHost: string,
  redactedUrl: string,
  tlsCa: string | ReadonlyArray<string> | undefined,
  timeout: Duration.Duration,
) {
  const proxy = proxyFor(targetHost);
  if (Option.isNone(proxy)) {
    return yield* new NativeChatTransportError({
      reason: "no-tailnet-proxy",
      url: redactedUrl,
    });
  }
  if (!isLoopbackProxy(proxy.value)) {
    return yield* new NativeChatTransportError({
      reason: "proxy-unavailable",
      url: redactedUrl,
      detail: "tailnet proxy endpoint must be loopback",
    });
  }
  const tunnel = yield* openConnectTunnel(proxy.value, targetHost, 443, redactedUrl, timeout);
  return yield* upgradeTlsOverTunnel(tunnel, targetHost, redactedUrl, tlsCa, timeout);
});

interface ProxiedHttpResponse {
  readonly status: number;
  readonly body: string;
  readonly bodyBytes: Uint8Array;
  readonly contentType: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly gatewayRefusal: string | undefined;
}

const ALLOWED_INBOUND_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "content-type",
  "cache-control",
  "etag",
  "content-disposition",
  "x-t3-orchestration-protocol",
]);

const sanitizeIncomingResponseHeaders = (
  headers: NodeHttp.IncomingHttpHeaders,
): Record<string, string> => {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (!ALLOWED_INBOUND_RESPONSE_HEADERS.has(lower) || value === undefined) continue;
    cleaned[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  return cleaned;
};

const sanitizeOutgoingHeaders = (
  headers: Readonly<Record<string, string>>,
  forbidOrigin: boolean,
): Record<string, string> => {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "cookie") continue;
    if (forbidOrigin && lower === "origin") continue;
    cleaned[key] = value;
  }
  return cleaned;
};

const oneShotAgent = (tlsSocket: NodeTls.TLSSocket): NodeHttp.Agent => {
  const agent = new NodeHttp.Agent({ keepAlive: false, maxSockets: 1 });
  agent.createConnection = () => tlsSocket;
  return agent;
};

const requestOverProxiedTls = Effect.fn("NativeChatTransport.requestOverProxiedTls")(
  function* (options: {
    readonly proxyFor: (host: string) => Option.Option<ProxyEndpoint>;
    readonly host: string;
    readonly path: string;
    readonly method: "GET" | "POST" | "PUT" | "DELETE";
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string | Uint8Array;
    readonly forbidOrigin: boolean;
    readonly tlsCa: string | ReadonlyArray<string> | undefined;
    readonly timeout: Duration.Duration;
    readonly maxBodyBytes?: number;
    readonly signal?: AbortSignal;
  }) {
    const maxBodyBytes = options.maxBodyBytes ?? MAX_HTTP_BODY_BYTES;
    const redactedUrl = redactUrl(`https://${options.host}${options.path}`);
    if (options.signal?.aborted === true) {
      return yield* new NativeChatTransportError({
        reason: "timeout",
        url: redactedUrl,
        detail: "HTTP request aborted",
      });
    }
    const tlsSocket = yield* openProxiedTlsSocket(
      options.proxyFor,
      options.host,
      redactedUrl,
      options.tlsCa,
      options.timeout,
    );
    const sanitizedHeaders = sanitizeOutgoingHeaders(options.headers, options.forbidOrigin);
    const bodyBytes =
      options.body === undefined
        ? undefined
        : typeof options.body === "string"
          ? Buffer.from(options.body, "utf8")
          : Buffer.from(options.body.buffer, options.body.byteOffset, options.body.byteLength);
    const requestHeaders: Record<string, string> = {
      Host: options.host,
      Accept: "application/json",
      Connection: "close",
      ...sanitizedHeaders,
      ...(bodyBytes === undefined ? {} : { "Content-Length": String(bodyBytes.length) }),
    };

    return yield* Effect.callback<ProxiedHttpResponse, NativeChatTransportError>((resume) => {
      let settled = false;
      const agent = oneShotAgent(tlsSocket);
      let cleanupAbort: (() => void) | undefined;
      const finish = (outcome: Effect.Effect<ProxiedHttpResponse, NativeChatTransportError>) => {
        if (settled) return;
        settled = true;
        cleanupAbort?.();
        agent.destroy();
        tlsSocket.destroy();
        resume(outcome);
      };

      const request = NodeHttp.request(
        {
          host: options.host,
          port: 443,
          method: options.method,
          path: options.path,
          headers: requestHeaders,
          agent,
        },
        (response) => {
          const status = response.statusCode ?? 0;
          // Redirects are a hard protocol error and are never followed.
          if (status >= 300 && status < 400) {
            response.resume();
            finish(
              Effect.fail(
                new NativeChatTransportError({
                  reason: "redirect-refused",
                  status,
                  url: redactedUrl,
                }),
              ),
            );
            return;
          }
          const cleanedHeaders = sanitizeIncomingResponseHeaders(response.headers);
          const rawRefusal = response.headers[GATEWAY_REFUSAL_HEADER];
          const gatewayRefusal = Array.isArray(rawRefusal) ? rawRefusal[0] : rawRefusal;
          const contentType = cleanedHeaders["content-type"] ?? "application/octet-stream";
          const chunks: Array<Buffer> = [];
          let totalBytes = 0;
          response.on("data", (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes > maxBodyBytes) {
              response.destroy();
              finish(
                Effect.fail(
                  new NativeChatTransportError({
                    reason: "invalid-response",
                    status,
                    url: redactedUrl,
                    detail: RESPONSE_BODY_EXCEEDED_DETAIL,
                  }),
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => {
            const raw = Buffer.concat(chunks);
            const bodyCopy = new Uint8Array(raw.length);
            bodyCopy.set(raw);
            finish(
              Effect.succeed({
                status,
                body: raw.toString("utf8"),
                bodyBytes: bodyCopy,
                contentType,
                headers: cleanedHeaders,
                gatewayRefusal,
              }),
            );
          });
          response.on("error", (cause: Error) => {
            finish(
              Effect.fail(
                new NativeChatTransportError({
                  reason: "proxy-unavailable",
                  url: redactedUrl,
                  detail: cause.message,
                }),
              ),
            );
          });
        },
      );

      request.on("error", (cause: Error) => {
        finish(
          Effect.fail(
            new NativeChatTransportError({
              reason: "proxy-unavailable",
              url: redactedUrl,
              detail: cause.message,
            }),
          ),
        );
      });

      const signal = options.signal;
      if (signal !== undefined) {
        const onAbort = () => {
          request.destroy();
          finish(
            Effect.fail(
              new NativeChatTransportError({
                reason: "timeout",
                url: redactedUrl,
                detail: "HTTP request aborted",
              }),
            ),
          );
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }

      if (bodyBytes !== undefined) request.write(bodyBytes);
      request.end();

      return Effect.sync(() => {
        if (!settled) {
          settled = true;
          cleanupAbort?.();
          request.destroy();
          agent.destroy();
          tlsSocket.destroy();
        }
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: options.timeout,
        orElse: () => {
          tlsSocket.destroy();
          return Effect.fail(
            new NativeChatTransportError({
              reason: "timeout",
              url: redactedUrl,
              detail: "HTTP request timed out",
            }),
          );
        },
      }),
    );
  },
);

// RFC 6455 masked client frame encoder.
const encodeClientFrame = (opcode: number, payload: Uint8Array): Buffer => {
  const mask = crypto.getRandomValues(new Uint8Array(4));
  const length = payload.length;
  let headerLength = 2;
  if (length >= 126 && length <= 0xffff) headerLength += 2;
  else if (length > 0xffff) headerLength += 8;
  const frame = Buffer.alloc(headerLength + 4 + length);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (length < 126) {
    frame[1] = 0x80 | length;
  } else if (length <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(length, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(length), 2);
  }
  frame.set(mask, headerLength);
  const payloadOffset = headerLength + 4;
  for (let index = 0; index < length; index += 1) {
    frame[payloadOffset + index] = (payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
  }
  return frame;
};

const isSendableCloseCode = (code: number): boolean =>
  Number.isInteger(code) &&
  ((code >= 1000 && code <= 1003) ||
    (code >= 1007 && code <= 1011) ||
    (code >= 3000 && code <= 4999));

const truncateUtf8 = (text: string, maxBytes: number): Buffer => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return bytes;
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end);
};

// RFC 6455 §7.4.1: reserved codes (1005, 1006, 1015) are local-only and never sent on the wire.
const encodeClosePayload = (code: number | undefined, reason: string): Uint8Array => {
  if (code === undefined || !isSendableCloseCode(code)) {
    return new Uint8Array(0);
  }
  const reasonBytes = truncateUtf8(reason, 123);
  const payload = Buffer.alloc(2 + reasonBytes.length);
  payload.writeUInt16BE(code, 0);
  reasonBytes.copy(payload, 2);
  return payload;
};

interface ParsedClosePayload {
  readonly code: number;
  readonly reason: string;
  readonly wireCode: number | undefined;
}

const parseClosePayload = (payload: Buffer): ParsedClosePayload => {
  if (payload.length === 0) return { code: 1005, reason: "", wireCode: undefined };
  if (payload.length === 1) {
    return { code: 1002, reason: "protocol error: truncated close frame", wireCode: 1002 };
  }
  const code = payload.readUInt16BE(0);
  const reason = payload.subarray(2).toString("utf8");
  return {
    code,
    reason,
    wireCode: isSendableCloseCode(code) ? code : undefined,
  };
};

// Opens a Chat WebSocket strictly through the helper CONNECT+TLS tunnel.
const openProxiedWebSocket = Effect.fn("NativeChatTransport.openProxiedWebSocket")(
  function* (options: {
    readonly proxyFor: (host: string) => Option.Option<ProxyEndpoint>;
    readonly host: string;
    readonly pathWithQuery: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly tlsCa: string | ReadonlyArray<string> | undefined;
    readonly timeout: Duration.Duration;
  }) {
    const redactedUrl = redactUrl(`wss://${options.host}${options.pathWithQuery}`);
    const tlsSocket = yield* openProxiedTlsSocket(
      options.proxyFor,
      options.host,
      redactedUrl,
      options.tlsCa,
      options.timeout,
    );
    const wsKey = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
    const expectedAccept = NodeCrypto.createHash("sha1")
      .update(`${wsKey}${WS_GUID}`)
      .digest("base64");

    const upgraded = yield* Effect.callback<
      { readonly socket: NodeNet.Socket; readonly head: Buffer },
      NativeChatTransportError
    >((resume) => {
      let settled = false;
      const agent = oneShotAgent(tlsSocket);
      const fail = (error: NativeChatTransportError) => {
        if (settled) return;
        settled = true;
        agent.destroy();
        tlsSocket.destroy();
        resume(Effect.fail(error));
      };

      const request = NodeHttp.request({
        host: options.host,
        port: 443,
        method: "GET",
        path: options.pathWithQuery,
        agent,
        headers: {
          Host: options.host,
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Key": wsKey,
          "Sec-WebSocket-Version": "13",
          ...sanitizeOutgoingHeaders(options.headers, true),
        },
      });

      request.on("upgrade", (response, socket, head) => {
        if (response.statusCode !== 101) {
          socket.destroy();
          fail(
            new NativeChatTransportError({
              reason: "websocket-upgrade-refused",
              status: response.statusCode ?? 0,
              url: redactedUrl,
            }),
          );
          return;
        }
        const accept = response.headers["sec-websocket-accept"];
        if (accept !== expectedAccept) {
          socket.destroy();
          fail(
            new NativeChatTransportError({
              reason: "websocket-protocol",
              url: redactedUrl,
              detail: "invalid Sec-WebSocket-Accept header",
            }),
          );
          return;
        }
        settled = true;
        resume(Effect.succeed({ socket, head }));
      });

      request.on("response", (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          response.resume();
          fail(
            new NativeChatTransportError({
              reason: "redirect-refused",
              status,
              url: redactedUrl,
            }),
          );
          return;
        }
        const refusalHeader = response.headers[GATEWAY_REFUSAL_HEADER];
        if (status !== 401) {
          response.resume();
          fail(
            new NativeChatTransportError({
              reason: "websocket-upgrade-refused",
              status,
              url: redactedUrl,
            }),
          );
          return;
        }
        const chunks: Array<Buffer> = [];
        let total = 0;
        const finishUpgradeRefusal = () => {
          const bodyText = Buffer.concat(chunks).toString("utf8");
          const errorCode = parseGatewayErrorCode(bodyText, refusalHeader);
          fail(
            new NativeChatTransportError({
              reason: "websocket-upgrade-refused",
              status,
              url: redactedUrl,
              ...(errorCode === undefined ? {} : { errorCode }),
            }),
          );
        };
        response.on("data", (chunk: Buffer) => {
          if (total < MAX_WS_ERROR_BODY_BYTES) {
            const remaining = MAX_WS_ERROR_BODY_BYTES - total;
            chunks.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining));
            total += Math.min(chunk.length, remaining);
          }
        });
        response.on("end", finishUpgradeRefusal);
        response.on("error", finishUpgradeRefusal);
      });

      request.on("error", (cause: Error) => {
        fail(
          new NativeChatTransportError({
            reason: "proxy-unavailable",
            url: redactedUrl,
            detail: cause.message,
          }),
        );
      });

      request.end();

      return Effect.sync(() => {
        if (!settled) {
          settled = true;
          request.destroy();
          agent.destroy();
          tlsSocket.destroy();
        }
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: options.timeout,
        orElse: () => {
          tlsSocket.destroy();
          return Effect.fail(
            new NativeChatTransportError({
              reason: "timeout",
              url: redactedUrl,
              detail: "WebSocket upgrade timed out",
            }),
          );
        },
      }),
    );

    const frameInbox = yield* Queue.unbounded<NativeChatWebSocketPayload, Cause.Done>();
    const closedDeferred = yield* Deferred.make<NativeChatWebSocketClose>();
    const socket = upgraded.socket;
    let closed = false;
    let closeSent = false;
    let buffer: Buffer = upgraded.head.length > 0 ? Buffer.from(upgraded.head) : Buffer.alloc(0);
    let fragmentedChunks: Array<Buffer> = [];
    let fragmentedBytes = 0;
    let fragmentedOpcode: number | undefined;

    const offerDataFrame = (opcode: number, data: Buffer) => {
      if (opcode === 0x1) {
        Queue.offerUnsafe(frameInbox, data.toString("utf8"));
      } else if (opcode === 0x2) {
        const copy = new Uint8Array(data.length);
        copy.set(data);
        Queue.offerUnsafe(frameInbox, copy);
      }
    };

    const finalizeClose = (info: NativeChatWebSocketClose) => {
      if (closed) return;
      closed = true;
      Deferred.doneUnsafe(closedDeferred, Effect.succeed(info));
      Queue.endUnsafe(frameInbox);
      if (!socket.destroyed) socket.destroy();
    };

    const sendCloseAndFinalize = (
      localCode: number,
      localReason: string,
      wireCode: number | undefined,
      wireReason = "",
    ) => {
      if (closed) return;
      closed = true;
      Deferred.doneUnsafe(closedDeferred, Effect.succeed({ code: localCode, reason: localReason }));
      Queue.endUnsafe(frameInbox);
      if (!closeSent && !socket.destroyed) {
        closeSent = true;
        socket.end(encodeClientFrame(0x8, encodeClosePayload(wireCode, wireReason)));
      } else if (!socket.destroyed) {
        socket.destroy();
      }
    };

    const processBuffer = () => {
      while (buffer.length >= 2) {
        if (closed) return;
        const first = buffer[0] ?? 0;
        const second = buffer[1] ?? 0;
        const fin = (first & 0x80) !== 0;
        const opcode = first & 0x0f;
        const masked = (second & 0x80) !== 0;
        if (masked) {
          sendCloseAndFinalize(1002, "protocol error: masked server frame", 1002);
          return;
        }
        let length = second & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          const bigLength = buffer.readBigUInt64BE(2);
          if (bigLength > BigInt(MAX_HTTP_BODY_BYTES)) {
            sendCloseAndFinalize(1009, "frame too large", 1009);
            return;
          }
          length = Number(bigLength);
          offset = 10;
        }
        if (length > MAX_HTTP_BODY_BYTES) {
          sendCloseAndFinalize(1009, "frame too large", 1009);
          return;
        }
        if (buffer.length < offset + length) return;
        const payload = buffer.subarray(offset, offset + length);
        buffer = buffer.subarray(offset + length);

        if (opcode === 0x8) {
          const info = parseClosePayload(payload);
          sendCloseAndFinalize(info.code, info.reason, info.wireCode, "");
          return;
        }
        if (opcode === 0x9) {
          if (!socket.destroyed) socket.write(encodeClientFrame(0xa, payload));
          continue;
        }
        if (opcode === 0xa) continue;
        if (opcode === 0x1 || opcode === 0x2) {
          if (fragmentedOpcode !== undefined) {
            sendCloseAndFinalize(1002, "protocol error: interleaved data frame", 1002);
            return;
          }
          if (fin) {
            offerDataFrame(opcode, payload);
          } else {
            fragmentedOpcode = opcode;
            fragmentedChunks = [Buffer.from(payload)];
            fragmentedBytes = payload.length;
          }
          continue;
        }
        if (opcode === 0x0) {
          if (fragmentedOpcode === undefined) {
            sendCloseAndFinalize(1002, "protocol error: unexpected continuation frame", 1002);
            return;
          }
          fragmentedBytes += payload.length;
          if (fragmentedBytes > MAX_HTTP_BODY_BYTES) {
            sendCloseAndFinalize(1009, "fragmented message too large", 1009);
            return;
          }
          fragmentedChunks.push(Buffer.from(payload));
          if (fin) {
            const assembled = Buffer.concat(fragmentedChunks);
            const messageOpcode = fragmentedOpcode;
            fragmentedOpcode = undefined;
            fragmentedChunks = [];
            fragmentedBytes = 0;
            offerDataFrame(messageOpcode, assembled);
          }
          continue;
        }
        sendCloseAndFinalize(1002, "protocol error: unsupported opcode", 1002);
        return;
      }
    };

    socket.on("data", (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      processBuffer();
    });
    socket.on("close", () => finalizeClose({ code: 1006, reason: "connection closed" }));
    socket.on("error", () => finalizeClose({ code: 1006, reason: "socket error" }));
    if (buffer.length > 0) processBuffer();

    const send = Effect.fn("NativeChatTransport.wsSend")(function* (
      payload: NativeChatWebSocketPayload,
    ) {
      if (closed || socket.destroyed) {
        return yield* new NativeChatTransportError({
          reason: "websocket-closed",
          url: redactedUrl,
        });
      }
      const frame =
        typeof payload === "string"
          ? encodeClientFrame(0x1, Buffer.from(payload, "utf8"))
          : encodeClientFrame(0x2, payload);
      yield* Effect.callback<void, NativeChatTransportError>((resume) => {
        socket.write(frame, (cause) => {
          if (cause !== undefined && cause !== null) {
            resume(
              Effect.fail(
                new NativeChatTransportError({
                  reason: "websocket-closed",
                  url: redactedUrl,
                  detail: cause.message,
                }),
              ),
            );
            return;
          }
          resume(Effect.void);
        });
      });
    });

    const close = (code = 1000, reason = "") =>
      Effect.sync(() => {
        if (closed) return;
        sendCloseAndFinalize(code, reason, code, reason);
      });

    const frames = Stream.fromQueue(frameInbox);
    const messages = Stream.filter(frames, (frame): frame is string => typeof frame === "string");

    return {
      redactedUrl,
      send,
      messages,
      frames,
      close,
      awaitClose: Deferred.await(closedDeferred),
    } satisfies NativeChatWebSocket;
  },
);

export interface NativeChatTransportOptions {
  // Resolves the active tailnet helper's loopback proxy endpoint for a host.
  readonly proxyFor: (host: string) => Option.Option<ProxyEndpoint>;
  // Hermetic TLS tests only: trusted test CA PEM. TLS verification stays strictly enabled.
  readonly tlsCa?: string | ReadonlyArray<string>;
  readonly requestTimeout?: Duration.Input;
  readonly nowMs?: Effect.Effect<number>;
}

export interface NativeChatTransportShape {
  readonly pair: (
    target: EnvironmentChatTarget,
    pairingToken: Redacted.Redacted<string>,
    dpopKeyPair: DpopKeyPair,
  ) => Effect.Effect<PairingCredential, NativeChatTransportError>;
  readonly exchangeBootstrap: (
    target: EnvironmentChatTarget,
    pairing: PairingCredential,
    dpopKeyPair: DpopKeyPair,
    clientMetadata?: ClientExchangeMetadata,
  ) => Effect.Effect<DpopAccessGrant, NativeChatTransportError>;
  readonly revokeClientSession: (
    target: EnvironmentChatTarget,
    sessionId: string,
    dpopKeyPair: DpopKeyPair,
    accessToken: Redacted.Redacted<string>,
  ) => Effect.Effect<boolean, NativeChatTransportError>;
  readonly issueWebSocketTicket: (
    target: EnvironmentChatTarget,
    accessToken: Redacted.Redacted<string>,
    dpopKeyPair: DpopKeyPair,
  ) => Effect.Effect<WebSocketTicket, NativeChatTransportError>;
  readonly issueWebSocketTicketFor: (
    target: EnvironmentChatTarget,
    accessToken: Redacted.Redacted<string>,
    dpopKeyPair: DpopKeyPair,
    use: WebSocketTicketUse,
  ) => Effect.Effect<WebSocketTicket, NativeChatTransportError>;
  readonly listThreads: (
    target: EnvironmentChatTarget,
    accessToken: Redacted.Redacted<string>,
    dpopKeyPair: DpopKeyPair,
  ) => Effect.Effect<NativeChatThreadListResult, NativeChatTransportError>;
  readonly requestAuthenticatedHttp: (
    target: EnvironmentChatTarget,
    accessToken: Redacted.Redacted<string>,
    dpopKeyPair: DpopKeyPair,
    request: AuthenticatedHttpRequest,
  ) => Effect.Effect<AuthenticatedHttpResponse, NativeChatTransportError>;
  readonly connectWebSocket: (
    target: EnvironmentChatTarget,
    ticket: WebSocketTicket,
    dpopKeyPair: DpopKeyPair,
  ) => Effect.Effect<NativeChatWebSocket, NativeChatTransportError>;
  readonly connectWebSocketPath: (
    target: EnvironmentChatTarget,
    ticket: WebSocketTicket,
    dpopKeyPair: DpopKeyPair,
    options: {
      readonly path: typeof WS_PATH | typeof WS_VOICE_PATH;
      readonly extraQuery?: ReadonlyArray<readonly [string, string]>;
    },
  ) => Effect.Effect<NativeChatWebSocket, NativeChatTransportError>;
}

export class NativeChatTransport extends Context.Service<
  NativeChatTransport,
  NativeChatTransportShape
>()("@lazurio/app-desktop/main/NativeChatTransport") {}

export const makeTransport = (options: NativeChatTransportOptions): NativeChatTransportShape => {
  const timeout = Duration.fromInputUnsafe(options.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT);
  const nowMs = options.nowMs ?? Clock.currentTimeMillis;

  return {
    pair: Effect.fn("NativeChatTransport.pair")(function* (
      target: EnvironmentChatTarget,
      pairingToken: Redacted.Redacted<string>,
      dpopKeyPair: DpopKeyPair,
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      const url = `${validated.chatOrigin}${PAIRING_PATH}`;
      const dpopProof = yield* dpopKeyPair.signProof({
        method: "POST",
        url,
        nowMs: yield* nowMs,
        accessToken: pairingToken,
      });
      const response = yield* requestOverProxiedTls({
        proxyFor: options.proxyFor,
        host: validated.chatHost,
        path: PAIRING_PATH,
        method: "POST",
        headers: {
          Authorization: `Bearer ${Redacted.value(pairingToken)}`,
          DPoP: dpopProof,
        },
        forbidOrigin: true,
        tlsCa: options.tlsCa,
        timeout,
      });
      if (response.status !== 200) {
        const errorCode = parseGatewayErrorCode(response.body, response.gatewayRefusal);
        return yield* new NativeChatTransportError({
          reason: "http-status",
          status: response.status,
          url,
          ...(errorCode === undefined ? {} : { errorCode }),
        });
      }
      const decoded = decodePairingAnswer(response.body);
      if (Option.isNone(decoded)) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "pairing answer failed schema validation",
        });
      }
      const value = decoded.value;
      const gatewayDescriptor =
        value.gateway === undefined ? Option.none() : decodeGatewayDescriptor(value.gateway);
      if (Option.isNone(gatewayDescriptor)) {
        return yield* new NativeChatTransportError({
          reason: "unsupported-gateway",
          url,
          detail: "unsupported gateway version: pairing answer lacks gateway v1 descriptor",
        });
      }
      const currentMs = yield* nowMs;
      const expiresAtMs = parseUtcTimestampMs(value.expiresAt);
      const leaseExpiresAtMs = parseUtcTimestampMs(value.leaseExpiresAt);
      const sessionExpiresAtMs = parseUtcTimestampMs(value.sessionExpiresAt);
      if (
        value.credential.trim() === "" ||
        expiresAtMs === undefined ||
        leaseExpiresAtMs === undefined ||
        sessionExpiresAtMs === undefined ||
        expiresAtMs <= currentMs ||
        leaseExpiresAtMs <= currentMs ||
        sessionExpiresAtMs <= currentMs ||
        sessionExpiresAtMs - currentMs > MAX_CHAT_SESSION_TTL_MS + CLOCK_SKEW_MS ||
        leaseExpiresAtMs > sessionExpiresAtMs + CLOCK_SKEW_MS
      ) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "pairing answer has invalid credential or unbounded expiry",
        });
      }
      return {
        environmentId: validated.environmentId,
        chatOrigin: validated.chatOrigin,
        credential: Redacted.make(value.credential, { label: "bootstrapCredential" }),
        expiresAtMs,
        leaseExpiresAtMs,
        sessionExpiresAtMs,
      } satisfies PairingCredential;
    }),

    exchangeBootstrap: Effect.fn("NativeChatTransport.exchangeBootstrap")(function* (
      target: EnvironmentChatTarget,
      pairing: PairingCredential,
      dpopKeyPair: DpopKeyPair,
      clientMetadata?: ClientExchangeMetadata,
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      if (
        pairing.environmentId !== validated.environmentId ||
        pairing.chatOrigin !== validated.chatOrigin
      ) {
        return yield* new NativeChatTransportError({
          reason: "invalid-target",
          url: validated.chatOrigin,
          detail: "pairing credential does not match requested Environment target",
        });
      }
      const url = `${validated.chatOrigin}${TOKEN_EXCHANGE_PATH}`;
      const dpopProof = yield* dpopKeyPair.signProof({
        method: "POST",
        url,
        nowMs: yield* nowMs,
      });
      const form = new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: Redacted.value(pairing.credential),
        subject_token_type: BOOTSTRAP_TOKEN_TYPE,
        requested_token_type: ACCESS_TOKEN_TYPE,
      });
      if (clientMetadata?.label !== undefined && clientMetadata.label.trim() !== "") {
        form.set("client_label", clientMetadata.label.trim());
      }
      if (clientMetadata?.deviceType !== undefined) {
        form.set("client_device_type", clientMetadata.deviceType);
      }
      if (clientMetadata?.os !== undefined && clientMetadata.os.trim() !== "") {
        form.set("client_os", clientMetadata.os.trim());
      }
      const response = yield* requestOverProxiedTls({
        proxyFor: options.proxyFor,
        host: validated.chatHost,
        path: TOKEN_EXCHANGE_PATH,
        method: "POST",
        headers: {
          DPoP: dpopProof,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
        forbidOrigin: true,
        tlsCa: options.tlsCa,
        timeout,
      });
      if (response.status !== 200) {
        const errorCode = parseGatewayErrorCode(response.body, response.gatewayRefusal);
        return yield* new NativeChatTransportError({
          reason: "http-status",
          status: response.status,
          url,
          ...(errorCode === undefined ? {} : { errorCode }),
        });
      }
      const decoded = decodeDpopTokenExchangeResponse(response.body);
      if (Option.isNone(decoded)) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "DPoP token exchange response failed schema validation",
        });
      }
      const grant = decoded.value;
      const currentMs = yield* nowMs;
      if (
        grant.access_token.trim() === "" ||
        !Number.isFinite(grant.expires_in) ||
        !(grant.expires_in > 0) ||
        grant.expires_in * 1000 > MAX_CHAT_SESSION_TTL_MS + CLOCK_SKEW_MS
      ) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "DPoP token exchange grant has invalid token or unbounded expiry",
        });
      }
      const accessTokenExpiresAtMs = Math.min(
        currentMs + Math.floor(grant.expires_in * 1000),
        pairing.sessionExpiresAtMs,
      );
      return {
        accessToken: Redacted.make(grant.access_token, { label: "chatAccessToken" }),
        accessTokenExpiresAtMs,
        scope: grant.scope,
      } satisfies DpopAccessGrant;
    }),

    revokeClientSession: Effect.fn("NativeChatTransport.revokeClientSession")(function* (
      target: EnvironmentChatTarget,
      sessionId: string,
      dpopKeyPair: DpopKeyPair,
      accessToken: Redacted.Redacted<string>,
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      if (sessionId.trim() === "") {
        return yield* new NativeChatTransportError({
          reason: "invalid-target",
          url: `${validated.chatOrigin}${CLIENT_REVOKE_PATH}`,
          detail: "sessionId must be non-empty",
        });
      }
      const url = `${validated.chatOrigin}${CLIENT_REVOKE_PATH}`;
      const dpopProof = yield* dpopKeyPair.signProof({
        method: "POST",
        url,
        nowMs: yield* nowMs,
        accessToken,
      });
      const body = encodeRevokeClientRequestBody({ sessionId });
      if (Option.isNone(body)) {
        return yield* new NativeChatTransportError({ reason: "invalid-target", url });
      }
      const response = yield* requestOverProxiedTls({
        proxyFor: options.proxyFor,
        host: validated.chatHost,
        path: CLIENT_REVOKE_PATH,
        method: "POST",
        headers: {
          Authorization: `DPoP ${Redacted.value(accessToken)}`,
          DPoP: dpopProof,
          "Content-Type": "application/json",
        },
        body: body.value,
        forbidOrigin: true,
        tlsCa: options.tlsCa,
        timeout,
      });
      if (response.status === 404) return false;
      if (response.status !== 200) {
        const errorCode = parseGatewayErrorCode(response.body, response.gatewayRefusal);
        return yield* new NativeChatTransportError({
          reason: "http-status",
          status: response.status,
          url,
          ...(errorCode === undefined ? {} : { errorCode }),
        });
      }
      const decoded = decodeRevokeClientResponse(response.body);
      if (Option.isNone(decoded)) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "client session revocation response failed schema validation",
        });
      }
      return decoded.value.revoked;
    }),

    issueWebSocketTicketFor: Effect.fn("NativeChatTransport.issueWebSocketTicketFor")(function* (
      target: EnvironmentChatTarget,
      accessToken: Redacted.Redacted<string>,
      dpopKeyPair: DpopKeyPair,
      use: WebSocketTicketUse,
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      const ticketPath = use === "media" ? WS_TICKET_MEDIA_PATH : WS_TICKET_RPC_PATH;
      const url = `${validated.chatOrigin}${ticketPath}`;
      const dpopProof = yield* dpopKeyPair.signProof({
        method: "POST",
        url,
        nowMs: yield* nowMs,
        accessToken,
      });
      const response = yield* requestOverProxiedTls({
        proxyFor: options.proxyFor,
        host: validated.chatHost,
        path: ticketPath,
        method: "POST",
        headers: {
          Authorization: `DPoP ${Redacted.value(accessToken)}`,
          DPoP: dpopProof,
        },
        forbidOrigin: true,
        tlsCa: options.tlsCa,
        timeout,
      });
      if (response.status !== 200) {
        const errorCode = parseGatewayErrorCode(response.body, response.gatewayRefusal);
        return yield* new NativeChatTransportError({
          reason: "http-status",
          status: response.status,
          url,
          ...(errorCode === undefined ? {} : { errorCode }),
        });
      }
      const decoded = decodeWsTicketResponse(response.body);
      if (Option.isNone(decoded)) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "WebSocket ticket response failed schema validation",
        });
      }
      const expiresAtMs = parseUtcTimestampMs(decoded.value.expiresAt);
      if (decoded.value.ticket.trim() === "" || expiresAtMs === undefined) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "WebSocket ticket or expiry is invalid",
        });
      }
      if (expiresAtMs <= (yield* nowMs)) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "WebSocket ticket is already expired",
        });
      }
      return {
        ticket: Redacted.make(decoded.value.ticket, { label: "wsTicket" }),
        expiresAtMs,
      } satisfies WebSocketTicket;
    }),

    issueWebSocketTicket: Effect.fn("NativeChatTransport.issueWebSocketTicket")(function* (
      target: EnvironmentChatTarget,
      accessToken: Redacted.Redacted<string>,
      dpopKeyPair: DpopKeyPair,
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      const url = `${validated.chatOrigin}${WS_TICKET_RPC_PATH}`;
      const dpopProof = yield* dpopKeyPair.signProof({
        method: "POST",
        url,
        nowMs: yield* nowMs,
        accessToken,
      });
      const response = yield* requestOverProxiedTls({
        proxyFor: options.proxyFor,
        host: validated.chatHost,
        path: WS_TICKET_RPC_PATH,
        method: "POST",
        headers: {
          Authorization: `DPoP ${Redacted.value(accessToken)}`,
          DPoP: dpopProof,
        },
        forbidOrigin: true,
        tlsCa: options.tlsCa,
        timeout,
      });
      if (response.status !== 200) {
        const errorCode = parseGatewayErrorCode(response.body, response.gatewayRefusal);
        return yield* new NativeChatTransportError({
          reason: "http-status",
          status: response.status,
          url,
          ...(errorCode === undefined ? {} : { errorCode }),
        });
      }
      const decoded = decodeWsTicketResponse(response.body);
      if (Option.isNone(decoded)) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "WebSocket ticket response failed schema validation",
        });
      }
      const expiresAtMs = parseUtcTimestampMs(decoded.value.expiresAt);
      if (decoded.value.ticket.trim() === "" || expiresAtMs === undefined) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "WebSocket ticket or expiry is invalid",
        });
      }
      if (expiresAtMs <= (yield* nowMs)) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "WebSocket ticket is already expired",
        });
      }
      return {
        ticket: Redacted.make(decoded.value.ticket, { label: "wsTicket" }),
        expiresAtMs,
      } satisfies WebSocketTicket;
    }),

    listThreads: Effect.fn("NativeChatTransport.listThreads")(function* (
      target: EnvironmentChatTarget,
      accessToken: Redacted.Redacted<string>,
      dpopKeyPair: DpopKeyPair,
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      const url = `${validated.chatOrigin}${SHELL_SNAPSHOT_PATH}`;
      const fetchShell = Effect.fn("NativeChatTransport.fetchShell")(function* (path: string) {
        const dpopProof = yield* dpopKeyPair.signProof({
          method: "GET",
          url,
          nowMs: yield* nowMs,
          accessToken,
        });
        return yield* requestOverProxiedTls({
          proxyFor: options.proxyFor,
          host: validated.chatHost,
          path,
          method: "GET",
          headers: {
            Authorization: `DPoP ${Redacted.value(accessToken)}`,
            DPoP: dpopProof,
            [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION,
          },
          forbidOrigin: true,
          tlsCa: options.tlsCa,
          timeout,
          maxBodyBytes: MAX_SHELL_SNAPSHOT_BODY_BYTES,
        });
      });

      // Try `?omitIdleSubagents=1` first under the 4 MiB cap, falling back once to
      // `omitOlderSettled=1` (fresh DPoP jti). If even the compact snapshot exceeds 4 MiB, return
      // `snapshotTruncated: true` so the session uses bounded WS RPC paging and search.
      const primaryResult = yield* fetchShell(`${SHELL_SNAPSHOT_PATH}?omitIdleSubagents=1`).pipe(
        Effect.result,
      );
      let response: ProxiedHttpResponse;
      if (primaryResult._tag === "Success") {
        response = primaryResult.success;
      } else if (
        primaryResult.failure.reason === "invalid-response" &&
        primaryResult.failure.status === 200 &&
        primaryResult.failure.detail === RESPONSE_BODY_EXCEEDED_DETAIL
      ) {
        const compactResult = yield* fetchShell(
          `${SHELL_SNAPSHOT_PATH}?omitIdleSubagents=1&omitOlderSettled=1`,
        ).pipe(Effect.result);
        if (compactResult._tag === "Success") {
          response = compactResult.success;
        } else if (
          compactResult.failure.reason === "invalid-response" &&
          compactResult.failure.status === 200 &&
          compactResult.failure.detail === RESPONSE_BODY_EXCEEDED_DETAIL
        ) {
          return {
            threads: [],
            snapshotTruncated: true,
          } satisfies NativeChatThreadListResult;
        } else {
          return yield* compactResult.failure;
        }
      } else {
        return yield* primaryResult.failure;
      }
      if (response.status !== 200) {
        const errorCode = parseGatewayErrorCode(response.body, response.gatewayRefusal);
        return yield* new NativeChatTransportError({
          reason: "http-status",
          status: response.status,
          url,
          ...(errorCode === undefined ? {} : { errorCode }),
        });
      }
      const parsed = parseShellSnapshotResult(response.body);
      if (Option.isNone(parsed)) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "orchestration shell snapshot response failed schema validation",
        });
      }
      return parsed.value;
    }),

    requestAuthenticatedHttp: Effect.fn("NativeChatTransport.requestAuthenticatedHttp")(function* (
      target: EnvironmentChatTarget,
      accessToken: Redacted.Redacted<string>,
      dpopKeyPair: DpopKeyPair,
      request: AuthenticatedHttpRequest,
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      if (
        !request.pathWithQuery.startsWith("/") ||
        request.pathWithQuery.includes("\r") ||
        request.pathWithQuery.includes("\n")
      ) {
        return yield* new NativeChatTransportError({
          reason: "invalid-target",
          url: validated.chatOrigin,
          detail: "HTTP proxy path must start with / without control characters",
        });
      }
      const pathnameOnly = request.pathWithQuery.split("?", 1)[0] ?? "/";
      const htu = `${validated.chatOrigin}${pathnameOnly}`;
      const dpopProof = yield* dpopKeyPair.signProof({
        method: request.method,
        url: htu,
        nowMs: yield* nowMs,
        accessToken,
      });
      const outgoingHeaders: Record<string, string> = {};
      if (request.headers !== undefined) {
        for (const [key, value] of Object.entries(request.headers)) {
          const lower = key.toLowerCase();
          if (
            lower === "authorization" ||
            lower === "dpop" ||
            lower === "lazurio-native-lease" ||
            lower === "lazurio-gateway-dpop" ||
            lower === "cookie" ||
            lower === "origin" ||
            lower === "host"
          ) {
            continue;
          }
          outgoingHeaders[key] = value;
        }
      }
      outgoingHeaders["Authorization"] = `DPoP ${Redacted.value(accessToken)}`;
      outgoingHeaders["DPoP"] = dpopProof;
      const effectiveTimeout =
        request.timeout === undefined ? timeout : Duration.fromInputUnsafe(request.timeout);
      const response = yield* requestOverProxiedTls({
        proxyFor: options.proxyFor,
        host: validated.chatHost,
        path: request.pathWithQuery,
        method: request.method,
        headers: outgoingHeaders,
        ...(request.body === undefined ? {} : { body: request.body }),
        forbidOrigin: true,
        tlsCa: options.tlsCa,
        timeout: effectiveTimeout,
        ...(request.maxResponseBytes === undefined
          ? {}
          : { maxBodyBytes: request.maxResponseBytes }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      const gatewayErrorCode =
        response.status === 401
          ? parseGatewayErrorCode(response.body, response.gatewayRefusal)
          : undefined;
      return {
        status: response.status,
        contentType: response.contentType,
        headers: response.headers,
        body: response.bodyBytes,
        ...(gatewayErrorCode === undefined ? {} : { gatewayErrorCode }),
      } satisfies AuthenticatedHttpResponse;
    }),

    connectWebSocketPath: Effect.fn("NativeChatTransport.connectWebSocketPath")(function* (
      target: EnvironmentChatTarget,
      ticket: WebSocketTicket,
      dpopKeyPair: DpopKeyPair,
      wsOptions: {
        readonly path: typeof WS_PATH | typeof WS_VOICE_PATH;
        readonly extraQuery?: ReadonlyArray<readonly [string, string]>;
      },
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      const htu = `${validated.chatOrigin}${wsOptions.path}`;
      const dpopProof = yield* dpopKeyPair.signProof({
        method: "GET",
        url: htu,
        nowMs: yield* nowMs,
        accessToken: ticket.ticket,
      });
      const query = new URLSearchParams();
      if (wsOptions.extraQuery !== undefined) {
        for (const [key, value] of wsOptions.extraQuery) {
          const lower = key.toLowerCase();
          if (
            lower === "wsticket" ||
            lower === "dpop" ||
            lower === "token" ||
            lower === "authorization"
          ) {
            continue;
          }
          query.set(key, value);
        }
      }
      if (wsOptions.path === WS_PATH && !query.has("orchestrationProtocol")) {
        query.set("orchestrationProtocol", ORCHESTRATION_PROTOCOL_VERSION);
      }
      query.set("wsTicket", Redacted.value(ticket.ticket));
      query.set("dpop", dpopProof);
      const pathWithQuery = `${wsOptions.path}?${query.toString()}`;
      return yield* openProxiedWebSocket({
        proxyFor: options.proxyFor,
        host: validated.chatHost,
        pathWithQuery,
        headers: {
          DPoP: dpopProof,
        },
        tlsCa: options.tlsCa,
        timeout,
      });
    }),

    connectWebSocket: Effect.fn("NativeChatTransport.connectWebSocket")(function* (
      target: EnvironmentChatTarget,
      ticket: WebSocketTicket,
      dpopKeyPair: DpopKeyPair,
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      const htu = `${validated.chatOrigin}${WS_PATH}`;
      const dpopProof = yield* dpopKeyPair.signProof({
        method: "GET",
        url: htu,
        nowMs: yield* nowMs,
        accessToken: ticket.ticket,
      });
      const query = new URLSearchParams({
        orchestrationProtocol: ORCHESTRATION_PROTOCOL_VERSION,
        wsTicket: Redacted.value(ticket.ticket),
        dpop: dpopProof,
      });
      const pathWithQuery = `${WS_PATH}?${query.toString()}`;
      return yield* openProxiedWebSocket({
        proxyFor: options.proxyFor,
        host: validated.chatHost,
        pathWithQuery,
        headers: {
          DPoP: dpopProof,
        },
        tlsCa: options.tlsCa,
        timeout,
      });
    }),
  };
};
