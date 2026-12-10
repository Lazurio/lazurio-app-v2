import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Mime from "effect/http/Mime";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

import { LOCAL_HOST, LOCAL_ORIGIN, LOCAL_SCHEME } from "./Navigation.ts";

// The app's own windows load from lazurio-app://shell, never from file://, so that their origin is
// fixed and their content security policy comes with every response. The structure follows
// ElectronProtocol in Lazurio/t3code's apps/desktop.

export const LOCAL_ENTRY = `${LOCAL_ORIGIN}/index.html`;

// The local windows need no network, no foreign script and no frames: everything they show comes
// from the app's own files or through the preload bridge.
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join("; ");

// Dedicated CSP strictly for the isolated Lazurio Chat bundle inside `persist:lazurio-chat`:
// allows only the exact pinned inline script SHA-256 hashes (no `'unsafe-inline'` for scripts)
// plus `'wasm-unsafe-eval'` (required at boot by bundled WASM modules, verified in E2E). Proxy
// fetch/media/image access is scoped to `lazurio-app:` (`lazurio-app://<envId>.env/`), while
// `script-src` remains strictly `'self'` so proxied responses can never execute as scripts.
export const chatBundleContentSecurityPolicy = (
  inlineScriptHashes: ReadonlyArray<string>,
): string => {
  const scriptTokens = [
    "'self'",
    "'wasm-unsafe-eval'",
    ...inlineScriptHashes.map((hash) => `'${hash}'`),
  ];
  return [
    "default-src 'none'",
    `script-src ${scriptTokens.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' lazurio-app: data: blob:",
    "font-src 'self' data:",
    "media-src 'self' lazurio-app: blob:",
    "worker-src 'self'",
    "connect-src 'self' lazurio-app:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    "object-src 'none'",
  ].join("; ");
};

class LocalSchemeError extends Schema.TaggedError<LocalSchemeError>()("LocalSchemeError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to register the ${LOCAL_SCHEME}: scheme.`;
  }
}

// Must run synchronously, before Electron emits ready.
export const registerPrivilegesSync = (): void => {
  Electron.protocol.registerSchemesAsPrivileged([
    {
      scheme: LOCAL_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        codeCache: true,
        corsEnabled: true,
      },
    },
  ]);
};

const withPolicy = (response: Response, policy: string = CONTENT_SECURITY_POLICY): Response => {
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", policy);
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(response.body, { status: response.status, headers });
};

// Pages the app serves only to its end-to-end tests: panel sample states.
const FIXTURE_VIEWS: ReadonlySet<string> = new Set(["agent-desktop-fixtures"]);

export const serveAsset = Effect.fn("LocalScheme.serveAsset")(function* (
  request: Request,
  assetDirectory: string,
  fixtures: boolean,
  options: { readonly rootIndex?: boolean } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const url = new URL(request.url);
  if (url.host !== LOCAL_HOST) return new Response(null, { status: 404 });
  if (!fixtures && FIXTURE_VIEWS.has(url.searchParams.get("view") ?? "")) {
    return new Response(null, { status: 404 });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405 });
  }
  const pathname = Option.getOrNull(Option.liftThrowable(decodeURIComponent)(url.pathname));
  if (pathname === null || pathname.includes("\0")) return new Response(null, { status: 400 });
  const effectivePathname =
    options.rootIndex === true && pathname === "/" ? "/index.html" : pathname;
  const root = path.resolve(assetDirectory);
  const assetPath = path.resolve(root, `.${effectivePathname}`);
  if (!assetPath.startsWith(root + path.sep)) {
    return new Response(null, { status: 404 });
  }
  const contents = yield* fileSystem.readFile(assetPath).pipe(Effect.orElseSucceed(() => null));
  if (contents === null) return new Response(null, { status: 404 });
  return new Response(request.method === "HEAD" ? null : new Uint8Array(contents), {
    headers: {
      "content-type": Option.getOrElse(Mime.getType(assetPath), () => "application/octet-stream"),
    },
  });
});

// Serves the files of assetDirectory on lazurio-app://shell for as long as the scope lives; the
// fixture pages only with `fixtures` (an unpackaged app under its end-to-end tests). When a
// dedicated session is passed (such as `persist:lazurio-chat`), registers strictly on that session.
export const serve = Effect.fn("LocalScheme.serve")(function* (
  assetDirectory: string,
  options: { readonly fixtures: boolean; readonly session?: Electron.Session },
) {
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runPromise = Effect.runPromiseWith(context);
  const targetProtocol = options.session?.protocol ?? Electron.protocol;
  yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        targetProtocol.handle(LOCAL_SCHEME, async (request) =>
          withPolicy(await runPromise(serveAsset(request, assetDirectory, options.fixtures))),
        ),
      catch: (cause) => new LocalSchemeError({ cause }),
    }),
    () => Effect.sync(() => targetProtocol.unhandle(LOCAL_SCHEME)),
  );
});

// Serves the pinned static Lazurio Chat web bundle STRICTLY on the isolated `persist:lazurio-chat`
// session (never on `defaultSession`), with hash-routed entrypoint and pinned script-hash CSP.
// Requests to `lazurio-app://<envId>.env/...` are delegated to the token-free main-process proxy.
export const serveChatBundle = Effect.fn("LocalScheme.serveChatBundle")(function* (
  bundleDirectory: string,
  options: {
    readonly session: Electron.Session;
    readonly inlineScriptHashes: ReadonlyArray<string>;
    readonly fixtures: boolean;
    readonly proxyEnvironmentRequest?: (request: Request) => Promise<Response>;
  },
) {
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runPromise = Effect.runPromiseWith(context);
  const targetProtocol = options.session.protocol;
  const policy = chatBundleContentSecurityPolicy(options.inlineScriptHashes);
  yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        targetProtocol.handle(LOCAL_SCHEME, async (request) => {
          const parsed = URL.parse(request.url);
          if (
            parsed !== null &&
            parsed.host !== LOCAL_HOST &&
            parsed.hostname.endsWith(".env") &&
            options.proxyEnvironmentRequest !== undefined
          ) {
            return options.proxyEnvironmentRequest(request);
          }
          return withPolicy(
            await runPromise(
              serveAsset(request, bundleDirectory, options.fixtures, { rootIndex: true }),
            ),
            policy,
          );
        }),
      catch: (cause) => new LocalSchemeError({ cause }),
    }),
    () => Effect.sync(() => targetProtocol.unhandle(LOCAL_SCHEME)),
  );
});
