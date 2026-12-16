import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { AutoUpdater } from "electron";
import type { AppUpdater } from "electron-updater";

interface UpdateEvents<Event extends string> {
  prependListener(event: Event, listener: () => void): void;
  on(event: Event, listener: () => void): void;
  off(event: Event, listener: () => void): void;
}

class HandoffError extends Schema.TaggedError<HandoffError, { readonly brand: unique symbol }>()(
  "MacUpdateHandoffError",
  {
    reason: Schema.Literals(["automatic", "used", "failed"]),
  },
) {}

export class MacUpdateHandoff extends Context.Service<
  MacUpdateHandoff,
  {
    readonly start: (options: { readonly relaunch: boolean }) => Effect.Effect<void, HandoffError>;
  }
>()("@lazurio/app-desktop/main/MacUpdateHandoff") {}

// Create once at the process boundary, outside any restartable service. Electron's events have
// no attempt ID. Even an interrupted request can complete later, so rebuilding the service
// from this layer must never grant another attempt.
export const layerForProcess = (
  native: Pick<AutoUpdater, "checkForUpdates"> &
    UpdateEvents<"update-downloaded" | "update-not-available" | "error">,
  updater: Pick<
    AppUpdater,
    "autoDownload" | "autoInstallOnAppQuit" | "autoRunAppAfterInstall" | "quitAndInstall"
  > &
    UpdateEvents<"error" | "update-not-available">,
) => {
  let used = false;
  return Layer.sync(MacUpdateHandoff, () => ({
    // Only after the library has prepared its feed and the host has stopped the helpers.
    start: ({ relaunch }) =>
      Effect.callback<void, HandoffError>((resume) => {
        if (used) return resume(Effect.fail(new HandoffError({ reason: "used" })));
        if (updater.autoDownload || updater.autoInstallOnAppQuit) {
          return resume(Effect.fail(new HandoffError({ reason: "automatic" })));
        }
        used = true;
        let waiting = true;
        // Claim confirmation before older listeners can emit a nested failure. Leave the
        // actual quit to the ordinary listener, after MacUpdater has seen the confirmation.
        const stopFailures = () => {
          native.off("error", failed);
          native.off("update-not-available", failed);
          updater.off("error", failed);
          updater.off("update-not-available", failed);
        };
        const detach = () => {
          waiting = false;
          stopFailures();
          native.off("update-downloaded", stopFailures);
          native.off("update-downloaded", confirmed);
        };
        const failed = () => {
          if (!waiting) return;
          detach();
          resume(Effect.fail(new HandoffError({ reason: "failed" })));
        };
        const confirmed = () => {
          if (!waiting) return;
          detach();
          // MacUpdater 6.8.9 has now observed the same native event. Calling it earlier
          // would leave its own quit listener armed after a native error.
          resume(
            Effect.try({
              try: () => {
                updater.autoRunAppAfterInstall = relaunch;
                updater.quitAndInstall();
              },
              catch: () => new HandoffError({ reason: "failed" }),
            }),
          );
        };
        try {
          // Observe each source before existing listeners, including native error forwarding.
          // A listener prepended later could still run ahead of these guards.
          native.prependListener("error", failed);
          native.prependListener("update-not-available", failed);
          updater.prependListener("error", failed);
          updater.prependListener("update-not-available", failed);
          native.prependListener("update-downloaded", stopFailures);
          native.on("update-downloaded", confirmed);
          native.checkForUpdates();
        } catch {
          failed();
        }
        // The host may interrupt a silent wait. This cannot revoke an OS request.
        return Effect.sync(detach);
      }),
  }));
};
