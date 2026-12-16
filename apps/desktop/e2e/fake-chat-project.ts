// A loopback-only upstream for the fake tailnet. The pinned renderer receives one project,
// no threads and the normal composer.stash binding. It must build the editor itself.
// @effect-diagnostics-next-line nodeBuiltinImport:off - WebSocket handshake and disposable test values.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The temporary profile holds the test CA.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Test-only TLS endpoint.
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Test CA path.
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { selfSigned } from "./certificate.ts";

const id = "00000000-0000-4000-8000-0000000000a1";
const baseHost = "stash.example.lazurio.io";
const host = `t3code.${baseHost}`;
const workspaceRoot = "/workspace/example";
const timestamp = "2026-03-17T19:12:28.000Z";
const project = {
  id: "project-example",
  title: "Test project",
  workspaceRoot,
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: timestamp,
  updatedAt: timestamp,
};
const snapshot = {
  schemaVersion: 2,
  snapshotSequence: 1,
  threads: [],
  archivedThreads: [],
  projects: [project],
};
const config = {
  environment: {
    environmentId: id,
    label: "Synthetic",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.1.14",
    orchestrationProtocolVersion: 2,
    capabilities: {
      repositoryIdentity: true,
      fileAttachments: { maxUploadBytes: 10000000 },
      issues: false,
      sideChats: true,
      freshContext: true,
    },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "t3_session",
  },
  cwd: workspaceRoot,
  keybindingsConfigPath: `${workspaceRoot}/.t3/keybindings.json`,
  keybindings: [
    {
      command: "composer.stash",
      shortcut: {
        key: "s",
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        modKey: true,
      },
      whenAst: { type: "not", node: { type: "identifier", name: "terminalFocus" } },
    },
  ],
  issues: [],
  availableEditors: [],
  providers: [
    {
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: timestamp,
      models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    },
  ],
  observability: {
    logsDirectoryPath: `${workspaceRoot}/.t3/logs`,
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: {},
  shellResumeCompletionMarker: true,
};

const decodeRpc = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      _tag: Schema.String,
      id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
      tag: Schema.optionalKey(Schema.String),
    }),
  ),
);

// NativeChatTransport writes one masked frame per client message. Fail the check on an
// unexpected frame rather than silently losing a possible dispatch. Retain counts only.
interface Activity {
  shells: number;
  dispatches: number;
  promptMessages: number;
  invalid: number;
}

interface Subscription {
  configured: boolean;
  subscribed: boolean;
}

const serveRpc = (
  socket: NodeNet.Socket,
  head: Buffer,
  activity: Activity,
  client: Subscription,
  prompts: readonly string[],
) => {
  const send = (message: unknown) => {
    const body = Buffer.from(JSON.stringify(message));
    const header =
      body.length < 126 ? [129, body.length] : [129, 126, body.length >> 8, body.length & 255];
    socket.write(Buffer.concat([Buffer.from(header), body]));
  };
  const receive = (text: string) => {
    if (prompts.some((prompt) => text.includes(prompt))) activity.promptMessages++;
    const rpc = decodeRpc(text);
    if (Option.isNone(rpc)) {
      activity.invalid++;
      return;
    }
    const { _tag, id: requestId, tag } = rpc.value;
    if (_tag === "Ping") return send({ _tag: "Pong" });
    if (_tag !== "Request") return;
    const chunk = (...values: readonly unknown[]) => send({ _tag: "Chunk", requestId, values });
    switch (tag) {
      case "subscribeServerConfig":
        client.configured = true;
        return chunk({ version: 1, type: "snapshot", config });
      case "subscribeTerminalMetadata":
        return chunk({ type: "snapshot", terminals: [] });
      case "orchestration.subscribeShell":
        activity.shells++;
        client.subscribed = true;
        return chunk({ kind: "snapshot", snapshot }, { kind: "synchronized" });
      case "orchestration.getArchivedShellSnapshot":
        return send({
          _tag: "Exit",
          requestId,
          exit: { _tag: "Success", value: { ...snapshot, schemaVersion: 1 } },
        });
      case "orchestration.dispatchCommand":
        activity.dispatches++;
    }
  };

  let pending = Buffer.alloc(0);
  const read = (data: Buffer) => {
    pending = Buffer.concat([pending, data]);
    while (pending.length >= 2) {
      const first = pending[0];
      const size = pending[1] ?? 0;
      if (first === 0x88) {
        socket.end();
        return;
      }
      if (first !== 0x81 || size < 128 || size === 255) {
        activity.invalid++;
        socket.destroy();
        return;
      }
      const offset = size === 254 ? 4 : 2;
      if (pending.length < offset) return;
      const length = offset === 4 ? pending.readUInt16BE(2) : size & 127;
      const end = offset + 4 + length;
      if (pending.length < end) return;
      const body = pending.subarray(offset + 4, end);
      for (let i = 0; i < length; i++) body[i] = (body[i] ?? 0) ^ (pending[offset + (i % 4)] ?? 0);
      receive(body.toString("utf8"));
      pending = pending.subarray(end);
    }
  };
  socket.on("data", read);
  socket.on("error", () => socket.destroy());
  read(head);
};

const disposable = () => NodeCrypto.randomBytes(24).toString("hex");
const expires = (seconds: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Effect.runSync(Clock.currentTimeMillis) + seconds * 1000));

export const startFakeChatProject = async (directory: string, prompts: readonly string[]) => {
  const activity: Activity = { shells: 0, dispatches: 0, promptMessages: 0, invalid: 0 };
  const tickets = new Set<string>();
  const clients = new Set<Subscription>();
  const certificate = selfSigned([host]);
  const ca = NodePath.join(directory, "project.pem");
  NodeFS.writeFileSync(ca, certificate.cert);
  const server = NodeHttps.createServer(certificate, (request, response) => {
    request.resume();
    const json = (value: unknown) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (request.headers.host === host) {
      switch (`${request.method} ${request.url}`) {
        case "POST /.lazurio/native/chat/pairing":
          return json({
            kind: "native-chat-pairing",
            gateway: { version: 1 },
            credential: disposable(),
            expiresAt: expires(90),
            leaseExpiresAt: expires(900),
            sessionExpiresAt: expires(7200),
          });
        case "POST /oauth/token":
          return json({
            access_token: disposable(),
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 900,
            scope: "orchestration:read orchestration:operate",
          });
        case "POST /api/auth/websocket-ticket/rpc": {
          const ticket = disposable();
          tickets.add(ticket);
          return json({ ticket, expiresAt: expires(40) });
        }
        case "GET /.well-known/t3/environment":
          return json(config.environment);
        case "GET /api/orchestration/shell":
          return json(snapshot);
        case "POST /api/auth/clients/revoke":
          return json({ revoked: true });
      }
    }
    response.writeHead(404).end();
  });
  const sockets = new Set<NodeNet.Socket>();
  server.on("upgrade", (request, socket: NodeNet.Socket, head) => {
    const key = request.headers["sec-websocket-key"];
    if (
      request.headers.host !== host ||
      !request.url?.startsWith("/ws?") ||
      typeof key !== "string"
    ) {
      socket.destroy();
      return;
    }
    const ticket = new URL(request.url, `https://${host}`).searchParams.get("wsTicket");
    if (!ticket || !tickets.delete(ticket)) {
      socket.destroy();
      return;
    }
    const client = { configured: false, subscribed: false };
    clients.add(client);
    sockets.add(socket);
    socket.on("close", () => {
      clients.delete(client);
      sockets.delete(socket);
    });
    const accept = NodeCrypto.createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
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
    serveRpc(socket, head, activity, client, prompts);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test project port");
  return {
    activity,
    // Arm before sign-in or cold launch. Late upgrades cannot reuse old tickets, and
    // old sockets can only update their own detached records, even on a duplicate.
    beginVisit: () => {
      tickets.clear();
      clients.clear();
    },
    hasShell: () => {
      // Chat also opens a probe socket. Both subscriptions must belong to the same live client.
      const configured = [...clients].filter((client) => client.configured);
      return configured.length === 1 && configured[0]?.subscribed === true;
    },
    env: {
      NODE_EXTRA_CA_CERTS: ca,
      LAZURIO_FAKE_UPSTREAM: `127.0.0.1:${address.port}`,
      LAZURIO_APP_DEV_TAILNETS: JSON.stringify([
        {
          tailnet: "stash-e2e",
          controlUrl: "https://control.e2e.lazurio.invalid",
          hostname: "stash-e2e-app",
          domains: [baseHost],
        },
      ]),
      LAZURIO_APP_E2E_NATIVE_CHAT_ENVIRONMENTS: JSON.stringify([
        { id, baseHost, kind: "work", apps: ["t3code"], state: "active" },
      ]),
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};
