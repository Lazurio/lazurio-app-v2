import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { messages } from "../ui/messages.ts";
import {
  APP_USER_MODEL_ID,
  beforeQuitStep,
  secondStart,
  showsStatus,
  closeStep,
  keepsRunningInTray,
  loginItem,
  noticeOnce,
  runUntilQuit,
  startQuitStep,
  startsHidden,
  trayMenu,
  trayTooltip,
} from "./Lifecycle.ts";

describe("Lifecycle", () => {
  it.effect("keeps waiting for work when closing the loading window rejects its load", () =>
    Effect.gen(function* () {
      const quit = yield* Deferred.make<Effect.Effect<void>>();
      const waiting = yield* Deferred.make<void>();
      const idle = yield* Deferred.make<void>();
      const steps: Array<string> = [];
      const finish = Effect.gen(function* () {
        steps.push("waiting");
        yield* Deferred.succeed(waiting, undefined);
        yield* Deferred.await(idle);
        steps.push("stopped");
      });
      const opening = Effect.gen(function* () {
        yield* Deferred.succeed(quit, finish);
        yield* Deferred.await(waiting);
        return yield* Effect.fail("window closed during load");
      });
      const program = yield* Effect.forkChild(runUntilQuit(opening, quit, true));
      yield* Deferred.await(waiting);
      yield* Effect.yieldNow;
      assert.deepStrictEqual(steps, ["waiting"]);
      yield* Deferred.succeed(idle, undefined);
      yield* Fiber.join(program);
      assert.deepStrictEqual(steps, ["waiting", "stopped"]);
    }),
  );

  it.effect("listens for a prepared quit before opening, even if opening fails synchronously", () =>
    Effect.gen(function* () {
      const quit = yield* Deferred.make<Effect.Effect<void>>();
      let finishes = 0;
      const finish = Effect.sync(() => {
        finishes += 1;
      });
      const opening = Effect.gen(function* () {
        yield* Deferred.succeed(quit, finish);
        yield* Deferred.succeed(quit, finish);
        return yield* Effect.fail("window closed");
      });
      yield* runUntilQuit(opening, quit, true);
      assert.strictEqual(finishes, 1);
    }),
  );

  it.effect("keeps the original window-first order without a prepared updater", () =>
    Effect.gen(function* () {
      const quit = yield* Deferred.make<Effect.Effect<void>>();
      yield* Deferred.succeed(quit, Effect.void);
      const error = yield* Effect.flip(runUntilQuit(Effect.fail("load failed"), quit, false));
      assert.strictEqual(error, "load failed");
    }),
  );

  it.effect("reports a window failure before any quit request", () =>
    Effect.gen(function* () {
      const quit = yield* Deferred.make<Effect.Effect<void>>();
      const error = yield* Effect.flip(runUntilQuit(Effect.fail("load failed"), quit, true));
      assert.strictEqual(error, "load failed");
    }),
  );

  it("hides the window when it closes, and closes it only while the app quits", () => {
    assert.strictEqual(closeStep(false), "hide");
    assert.strictEqual(closeStep(true), "close");
    assert.strictEqual(closeStep(false, true), "keep");
    assert.strictEqual(closeStep(true, true), "close");
  });

  it("keeps running in the notification area on Windows and Linux, and in the Dock on a Mac", () => {
    assert.isTrue(keepsRunningInTray("win32"));
    assert.isTrue(keepsRunningInTray("linux"));
    assert.isFalse(keepsRunningInTray("darwin"));
  });

  it("sends every quit through the program's own end while it runs", () => {
    // Quit from the tray (app.quit), Cmd+Q or a session's end: the program installs a ready update
    // or joins an install, stops the helpers, and only then quits.
    assert.strictEqual(beforeQuitStep("quit"), "end-program");
    assert.strictEqual(beforeQuitStep("install"), "install");
    assert.strictEqual(beforeQuitStep("wait"), "wait");
  });

  it("holds a quit that comes while the app starts, until its own quit is ready", () => {
    // Before the proper before-quit is registered, and again once it is released while the app
    // ends: a quit then would end Electron without stopping the helpers.
    assert.strictEqual(startQuitStep(false), "hold");
    assert.strictEqual(startQuitStep(true), "pass");
  });

  it("starts hidden only when started with --hidden", () => {
    assert.isTrue(startsHidden(["Lazurio App.exe", "--hidden"]));
    assert.isFalse(startsHidden(["Lazurio App.exe"]));
    assert.isFalse(startsHidden(["electron", ".", "--hidden-thing"]));
  });

  it("quits on a second start with --quit, and shows the window on any other", () => {
    assert.strictEqual(secondStart(["Lazurio App.exe", "--quit"]), "quit");
    assert.strictEqual(secondStart(["Lazurio App.exe"]), "show");
    assert.strictEqual(secondStart(["Lazurio App.exe", "--hidden"]), "show");
    assert.strictEqual(secondStart(["Lazurio App.exe", "--show-status"]), "show-status");
    assert.isTrue(showsStatus(["Lazurio App.exe", "--show-status"]));
    assert.isFalse(showsStatus(["Lazurio App.exe"]));
    // A coordinator opens the Agent Desktop window over SSH, without a click.
    assert.strictEqual(secondStart(["Lazurio App.exe", "--show-agent-desktop"]), "agent-desktop");
    assert.strictEqual(secondStart(["x", "--show-agent-desktop", "--quit"]), "quit");
    // --show-native-chat is ignored when the feature flag is off, and honored when on.
    assert.strictEqual(secondStart(["Lazurio App.exe", "--show-native-chat"]), "show");
    assert.strictEqual(secondStart(["Lazurio App.exe", "--show-native-chat"], false), "show");
    assert.strictEqual(secondStart(["Lazurio App.exe", "--show-native-chat"], true), "native-chat");
  });

  it("starts at the sign-in to Windows only from a packaged app on Windows", () => {
    assert.deepStrictEqual(
      loginItem({ platform: "win32", packaged: true }),
      Option.some({ openAtLogin: true, args: ["--hidden"], name: "io.lazurio.app" }),
    );
    assert.isTrue(Option.isNone(loginItem({ platform: "win32", packaged: false })));
    assert.isTrue(Option.isNone(loginItem({ platform: "darwin", packaged: true })));
    assert.isTrue(Option.isNone(loginItem({ platform: "linux", packaged: true })));
  });

  it.effect(
    "names the AppUserModelID of the shortcut, and the uninstaller removes its Run value",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const desktop = path.resolve(import.meta.dirname, "..", "..");
        const builder = yield* fileSystem.readFileString(
          path.join(desktop, "electron-builder.yml"),
        );
        assert.include(builder.split("\n"), `appId: ${APP_USER_MODEL_ID}`);
        const installer = yield* fileSystem.readFileString(
          path.join(desktop, "build", "installer.nsh"),
        );
        assert.include(
          installer,
          `DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "${APP_USER_MODEL_ID}"`,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Tray.ts and Tray.serveMenuBar load these from resources/icons in a packaged app: a missing file
  // gives an empty image, and the icon would vanish without an error.
  it.effect("packs the tray's icon and the Mac's menu-bar template under resources/icons", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const desktop = path.resolve(import.meta.dirname, "..", "..");
      const builder = yield* fileSystem.readFileString(path.join(desktop, "electron-builder.yml"));
      for (const file of ["icon.png", "trayTemplate.png", "trayTemplate@2x.png"]) {
        assert.include(builder, `  - from: build/${file}\n    to: icons/${file}\n`);
        assert.isTrue(yield* fileSystem.exists(path.join(desktop, "build", file)), file);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("offers Open, the app's status, Agent Desktop and Quit in the tray's menu, in either language", () => {
    const calls: Array<string> = [];
    const actions = {
      show: () => calls.push("show"),
      showStatus: () => calls.push("status"),
      checkUpdates: () => calls.push("check-updates"),
      agentDesktop: () => calls.push("agent-desktop"),
      stopAgent: () => calls.push("stop"),
      quit: () => calls.push("quit"),
    };
    const cs = trayMenu(messages.cs.tray, actions, false);
    assert.deepStrictEqual(
      cs.map((item) => item.label),
      [
        "Otevřít Lazurio App",
        "Stav aplikace",
        "Zkontrolovat aktualizace…",
        "Agent Desktop…",
        "Ukončit Lazurio App",
      ],
    );
    for (const item of cs) item.click();
    assert.deepStrictEqual(calls, ["show", "status", "check-updates", "agent-desktop", "quit"]);
    assert.deepStrictEqual(
      trayMenu(messages.en.tray, actions, false).map((item) => item.label),
      [
        "Open Lazurio App",
        "App status",
        "Check for updates…",
        "Agent Desktop…",
        "Quit Lazurio App",
      ],
    );
    // A ready update: the same item restarts into it.
    assert.strictEqual(
      trayMenu(messages.en.tray, actions, false, "0.1.12")[2]?.label,
      "Restart and update to 0.1.12",
    );
  });

  it("offers Stop while an agent works, and says so in the tooltip", () => {
    const calls: Array<string> = [];
    const actions = {
      show: () => {},
      showStatus: () => {},
      checkUpdates: () => {},
      agentDesktop: () => {},
      stopAgent: () => calls.push("stop"),
      quit: () => {},
    };
    const working = trayMenu(messages.cs.tray, actions, true);
    assert.deepStrictEqual(
      working.map((item) => item.label),
      [
        "Otevřít Lazurio App",
        "Stav aplikace",
        "Zkontrolovat aktualizace…",
        "Agent Desktop…",
        "Zastavit agenta",
        "Ukončit Lazurio App",
      ],
    );
    working[4]?.click();
    assert.deepStrictEqual(calls, ["stop"]);
    assert.strictEqual(trayTooltip(messages.cs.tray, false), "Lazurio App");
    assert.strictEqual(
      trayTooltip(messages.cs.tray, true),
      "Lazurio App: agent pracuje na tomto počítači",
    );
    assert.strictEqual(
      trayTooltip(messages.en.tray, true),
      "Lazurio App: an agent is working on this computer",
    );
  });

  it.effect("shows the notice of the first hidden window once, also across starts", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const path = (yield* Path.Path).join(directory, "tray.json");
      let shown = 0;
      const show = Effect.sync(() => {
        shown += 1;
      });
      const first = yield* noticeOnce(path, show);
      yield* first;
      yield* first;
      assert.strictEqual(shown, 1);
      assert.deepStrictEqual(JSON.parse(yield* fileSystem.readFileString(path)), {
        hiddenNoticeShown: true,
      });
      // The app starts again.
      yield* yield* noticeOnce(path, show);
      assert.strictEqual(shown, 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("has saved the notice before it says it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const path = (yield* Path.Path).join(directory, "tray.json");
      let savedWhenShown: unknown = null;
      const notice = yield* noticeOnce(
        path,
        fileSystem.readFileString(path).pipe(
          Effect.map((text) => JSON.parse(text)),
          Effect.orElseSucceed(() => "missing"),
          Effect.map((saved) => {
            savedWhenShown = saved;
          }),
        ),
      );
      yield* notice;
      assert.deepStrictEqual(savedWhenShown, { hiddenNoticeShown: true });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("shows the notice once per run when it cannot be saved", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      // A directory where the file belongs: the save fails.
      const path = (yield* Path.Path).join(directory, "tray.json");
      yield* fileSystem.makeDirectory(path);
      let shown = 0;
      const notice = yield* noticeOnce(
        path,
        Effect.sync(() => {
          shown += 1;
        }),
      );
      yield* notice;
      yield* notice;
      assert.strictEqual(shown, 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
