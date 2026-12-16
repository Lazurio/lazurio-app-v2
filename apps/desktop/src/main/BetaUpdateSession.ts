import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { OnBeforeRequestListenerDetails, OnHeadersReceivedListenerDetails } from "electron";
import type { AppUpdater } from "electron-updater";
import { resolveFiles } from "electron-updater/out/providers/Provider.js";

import {
  acceptsBetaManifestUrl,
  acceptsBetaUpdate,
  acceptsBetaUpdateConfig,
  type BetaUpdateHost,
} from "./BetaUpdatePolicy.ts";
import { runsAtLeast } from "./UpdateChannel.ts";

type Request = Pick<OnBeforeRequestListenerDetails, "id" | "url" | "method">;
type Headers = Pick<OnHeadersReceivedListenerDetails, "id" | "url" | "statusCode">;
export interface Preparation {
  readonly version: string;
  readonly name: string;
  readonly size: number;
  readonly sha512: string;
  readonly requested: boolean;
}

interface Attempt {
  readonly signal: AbortSignal;
  invalid: boolean;
  onSettled?: () => void;
  archive?: string;
  request?: Request;
  accepted: boolean;
}

class BetaUpdateCheckError extends Schema.TaggedError<
  BetaUpdateCheckError,
  { readonly brand: unique symbol }
>()("BetaUpdateCheckError", {
  reason: Schema.Literals(["busy", "refused", "failed"]),
}) {}

const isCheckError = Schema.is(BetaUpdateCheckError);

// One owner for the lifetime of the updater and its private netSession. Only that owner
// may forward onBeforeRequest and onHeadersReceived here. Electron replaces listeners,
// so this code never registers one. Do not also download or publish from updater events.
export const makeBetaUpdateSession = (
  updater: Pick<
    AppUpdater,
    | "checkForUpdates"
    | "downloadUpdate"
    | "autoDownload"
    | "autoInstallOnAppQuit"
    | "disableDifferentialDownload"
    | "allowDowngrade"
    | "channel"
  >,
  identity: unknown,
  host: BetaUpdateHost,
  config: unknown,
  ownerOpen: () => boolean = () => true,
) => {
  let active: Attempt | undefined;
  let retired = false;
  let prepared: Preparation | "using" | undefined;

  // A hint for the next check: a displayed version may outlive its preparation.
  // Only usePrepared can claim it, even when this comparison just succeeded.
  const isPrepared = (expected: Preparation) =>
    ownerOpen() && prepared !== undefined && prepared !== "using" && prepared === expected;

  // Identity is local to this owner. Consume at execution, not when constructing the
  // effect, and exclude checks through use. A failure never restores the selection.
  const usePrepared = <A, E, R>(expected: Preparation, use: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.suspend(() => {
        if (active || prepared === "using")
          return Effect.fail(new BetaUpdateCheckError({ reason: "busy" }));
        if (!isPrepared(expected))
          return Effect.fail(new BetaUpdateCheckError({ reason: "refused" }));
        prepared = "using";
        return Effect.void;
      }),
      // A refused late confirmation must not start a new failure record or recovery
      // for an owner that is already gone.
      () =>
        use.pipe(
          Effect.mapError((error) =>
            ownerOpen() ? error : new BetaUpdateCheckError({ reason: "refused" }),
          ),
        ),
      () =>
        Effect.sync(() => {
          prepared = undefined;
        }),
    );

  const current = (attempt: Attempt) => ownerOpen() && !attempt.invalid && !attempt.signal.aborted;
  const connectionChanged = () => {
    if (active) active.invalid = true;
  };
  // A route change preserves an accepted preparation. Ending this owner must not.
  // Keep the request guards until the underlying library promise settles, even if
  // its caller was interrupted. Closing the scope never waits for the network.
  const retire = (detach?: () => void) => {
    retired = true;
    prepared = undefined;
    connectionChanged();
    if (!detach) return;
    if (active) active.onSettled = detach;
    else detach();
  };
  const deny = () => {
    connectionChanged();
    return { cancel: true };
  };

  const beforeRequest = ({ id, url, method }: Request) => {
    const attempt = active;
    if (
      !attempt ||
      !current(attempt) ||
      attempt.request ||
      method !== "GET" ||
      (attempt.archive === undefined
        ? !acceptsBetaManifestUrl(host.source, url)
        : url !== attempt.archive)
    )
      return deny();
    attempt.request = { id, url, method };
    return { cancel: false };
  };
  const headersReceived = ({ id, url, statusCode }: Headers) => {
    const attempt = active;
    if (
      !attempt ||
      !current(attempt) ||
      attempt.accepted ||
      attempt.request?.id !== id ||
      attempt.request.url !== url ||
      statusCode !== 200
    )
      return deny();
    attempt.accepted = true;
    return { cancel: false };
  };

  const check = (ready?: string) =>
    Effect.tryPromise({
      try: async (signal) => {
        // checkForUpdates and downloadUpdate reuse outstanding promises. Keep this slot
        // through their settlement even when the caller has stopped waiting.
        if (retired || !ownerOpen()) throw new BetaUpdateCheckError({ reason: "refused" });
        if (active || prepared === "using") throw new BetaUpdateCheckError({ reason: "busy" });
        const attempt: Attempt = { signal, invalid: false, accepted: false };
        active = attempt;
        const refused = new BetaUpdateCheckError({ reason: "refused" });
        try {
          if (
            host.source.channel !== "nightly" ||
            updater.channel !== host.source.channel ||
            updater.autoDownload ||
            updater.autoInstallOnAppQuit ||
            updater.allowDowngrade ||
            // A block map would introduce a third, unchecked target before the ZIP.
            !updater.disableDifferentialDownload ||
            !acceptsBetaUpdateConfig(identity, host, config)
          )
            throw refused;
          const result = await updater.checkForUpdates();
          if (
            !current(attempt) ||
            !attempt.accepted ||
            !attempt.request ||
            !result ||
            result.downloadPromise
          )
            throw refused;
          if (!result.isUpdateAvailable) return Option.none();
          const info = result.updateInfo;
          const response = { url: attempt.request.url, redirected: false };
          // The generic resolver supplies candidates. The request hook checks the
          // actual target selected by MacUpdater, including its architecture.
          const file = resolveFiles(info, new URL(host.source.url)).find((candidate) =>
            acceptsBetaUpdate(host, response, info, candidate),
          );
          if (!file || file.info.size === undefined) throw refused;
          if (ready !== undefined && runsAtLeast(ready, info.version)) return Option.none();
          const { version } = info;
          const { url: name, size, sha512 } = file.info;
          attempt.archive = file.url.href;
          delete attempt.request;
          attempt.accepted = false;
          if (!current(attempt)) throw refused;
          // Even a failed download or cache lookup can displace the previous feed.
          prepared = undefined;
          const paths = await updater.downloadUpdate();
          // A cache hit can resolve without a request. Neither outcome proves file
          // contents or that the native updater has consumed anything.
          if (
            !current(attempt) ||
            (attempt.request && !attempt.accepted) ||
            paths.length !== 1 ||
            !paths[0]?.endsWith("/" + name)
          )
            throw refused;
          prepared = Object.freeze({ version, name, size, sha512, requested: attempt.accepted });
          return Option.some(prepared);
        } finally {
          active = undefined;
          attempt.onSettled?.();
        }
      },
      catch: (e) => (isCheckError(e) ? e : new BetaUpdateCheckError({ reason: "failed" })),
    });
  const currentPreparation = () => (!ownerOpen() || prepared === "using" ? undefined : prepared);
  return {
    beforeRequest,
    headersReceived,
    connectionChanged,
    retire,
    check,
    current: currentPreparation,
    isPrepared,
    usePrepared,
  };
};
