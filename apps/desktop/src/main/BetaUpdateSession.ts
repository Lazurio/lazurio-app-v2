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
interface Attempt {
  readonly signal: AbortSignal;
  invalid: boolean;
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
) => {
  let active: Attempt | undefined;
  const current = (attempt: Attempt) => !attempt.invalid && !attempt.signal.aborted;
  const connectionChanged = () => {
    if (active) active.invalid = true;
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
        if (active) throw new BetaUpdateCheckError({ reason: "busy" });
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
          if (!file) throw refused;
          if (ready !== undefined && runsAtLeast(ready, info.version)) return Option.none();
          attempt.archive = file.url.href;
          delete attempt.request;
          attempt.accepted = false;
          if (!current(attempt)) throw refused;
          const paths = await updater.downloadUpdate();
          // A cache hit can resolve without a request. Neither outcome proves file
          // contents or that the native updater has consumed anything.
          if (
            !current(attempt) ||
            (attempt.request && !attempt.accepted) ||
            paths.length !== 1 ||
            !paths[0]?.endsWith("/" + file.info.url)
          )
            throw refused;
          return Option.some({ version: info.version, requested: attempt.accepted });
        } finally {
          active = undefined;
        }
      },
      catch: (e) => (isCheckError(e) ? e : new BetaUpdateCheckError({ reason: "failed" })),
    });
  return { beforeRequest, headersReceived, connectionChanged, check };
};
