import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  asksForMicrophone,
  CLIPBOARD_AFTER_INPUT_MS,
  mayUseMicrophone,
  mayWriteClipboard,
  mediaTypesOf,
} from "./PagePermissions.ts";

describe("the one permission a page gets", () => {
  it("lets a page write only within five seconds of a person's click or key in it", () => {
    const write = (sinceInput: number | undefined) =>
      mayWriteClipboard("clipboard-sanitized-write", {
        address: "https://launchpad.env.example.lazurio.io/",
        isMainFrame: true,
        sinceInput,
      });
    assert.isTrue(write(0));
    assert.isTrue(write(CLIPBOARD_AFTER_INPUT_MS));
    assert.isFalse(write(CLIPBOARD_AFTER_INPUT_MS + 1));
    assert.isFalse(write(undefined));
    assert.isFalse(write(-1));
  });

  it("lets a page of Lazurio write text to the clipboard from its main frame", () => {
    for (const address of [
      "https://launchpad.env.example.lazurio.io/onboarding",
      "https://dashboard.lazurio.ai/home",
      "https://notes.example.lazurio.app/",
      "https://launchpad.env.example.lazurio.io",
    ]) {
      assert.isTrue(
        mayWriteClipboard("clipboard-sanitized-write", {
          address,
          isMainFrame: true,
          sinceInput: 100,
        }),
        address,
      );
    }
  });

  it("refuses reading, subframes, pages outside Lazurio and every other permission", () => {
    const lazurio = "https://launchpad.env.example.lazurio.io/";
    assert.isFalse(
      mayWriteClipboard("clipboard-read", { address: lazurio, isMainFrame: true, sinceInput: 100 }),
    );
    assert.isFalse(
      mayWriteClipboard("deprecated-sync-clipboard-read", {
        address: lazurio,
        isMainFrame: true,
        sinceInput: 100,
      }),
    );
    assert.isFalse(
      mayWriteClipboard("clipboard-sanitized-write", {
        address: lazurio,
        isMainFrame: false,
        sinceInput: 100,
      }),
    );
    for (const permission of ["media", "notifications", "geolocation", "fullscreen", "unknown"]) {
      assert.isFalse(
        mayWriteClipboard(permission, { address: lazurio, isMainFrame: true, sinceInput: 100 }),
      );
    }
    for (const address of [
      "https://github.com/login",
      "http://launchpad.env.example.lazurio.io/",
      "https://evil-lazurio.io/",
      "https://lazurio.io.example.com/",
      "https://other.lazurio.ai/",
      "http://127.0.0.1:8080/",
      "lazurio-app://shell/index.html",
      "not an address",
      undefined,
    ]) {
      assert.isFalse(
        mayWriteClipboard("clipboard-sanitized-write", {
          address,
          isMainFrame: true,
          sinceInput: 100,
        }),
        String(address),
      );
    }
  });
});

describe("asksForMicrophone", () => {
  it("is a request for media with audio, alone or with video", () => {
    assert.isTrue(asksForMicrophone("media", { mediaTypes: ["audio"] }));
    assert.isTrue(asksForMicrophone("media", { mediaTypes: ["video", "audio"] }));
  });

  it("is no request for the camera alone, nor for anything else", () => {
    assert.isFalse(asksForMicrophone("media", { mediaTypes: ["video"] }));
    assert.isFalse(asksForMicrophone("media", {}));
    assert.isFalse(asksForMicrophone("media", { mediaTypes: "audio" }));
    assert.isFalse(asksForMicrophone("notifications", { mediaTypes: ["audio"] }));
  });
});

describe("Chat's microphone for dictation", () => {
  const CHAT = { address: "lazurio-app://shell/index.html#/new", isMainFrame: true };

  it.each([
    { case: "a request for the microphone", permission: "media", media: ["audio"] },
    {
      case: "a check of the microphone",
      permission: "media",
      media: mediaTypesOf({ mediaType: "audio" }),
    },
  ])("lets the Chat bundle's main frame have $case", ({ permission, media }) => {
    assert.isTrue(mayUseMicrophone(permission, media, CHAT));
  });

  it.each([
    { case: "the camera", permission: "media", media: ["video"], page: CHAT },
    {
      case: "the microphone with the camera",
      permission: "media",
      media: ["audio", "video"],
      page: CHAT,
    },
    { case: "media it does not name", permission: "media", media: [], page: CHAT },
    {
      case: "a check of unknown media",
      permission: "media",
      media: mediaTypesOf({ mediaType: "unknown" }),
      page: CHAT,
    },
    { case: "another permission", permission: "notifications", media: ["audio"], page: CHAT },
    {
      case: "a subframe",
      permission: "media",
      media: ["audio"],
      page: { ...CHAT, isMainFrame: false },
    },
    {
      case: "a remote page",
      permission: "media",
      media: ["audio"],
      page: { address: "https://t3code.team-01.example.lazurio.io/", isMainFrame: true },
    },
    {
      case: "another host of the app's scheme",
      permission: "media",
      media: ["audio"],
      page: { address: "lazurio-app://other/index.html", isMainFrame: true },
    },
    {
      case: "a page without an address",
      permission: "media",
      media: ["audio"],
      page: { address: undefined, isMainFrame: true },
    },
  ])("refuses $case", ({ permission, media, page }) => {
    assert.isFalse(mayUseMicrophone(permission, media, page));
  });

  it("reads the media of a request and of a check, and none of anything else", () => {
    assert.deepStrictEqual(mediaTypesOf({ mediaTypes: ["audio", "video"] }), ["audio", "video"]);
    assert.deepStrictEqual(mediaTypesOf({ mediaType: "audio" }), ["audio"]);
    assert.deepStrictEqual(mediaTypesOf({ mediaTypes: "audio" }), []);
    assert.deepStrictEqual(mediaTypesOf({}), []);
  });
});

// What macOS says when it asks for the microphone (electron-builder.yml): the sentence in English in
// Info.plist, and in Czech in cs.lproj/InfoPlist.strings, which the Mac's build packs.
describe("the sentences macOS asks with", () => {
  it.effect("are in English in Info.plist and in Czech beside it, for each it asks", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const desktop = path.resolve(import.meta.dirname, "..", "..");
      const builder = yield* fileSystem.readFileString(path.join(desktop, "electron-builder.yml"));
      const czech = yield* fileSystem.readFileString(
        path.join(desktop, "build", "cs.lproj", "InfoPlist.strings"),
      );
      assert.include(
        builder,
        "    - from: build/cs.lproj/InfoPlist.strings\n      to: cs.lproj/InfoPlist.strings\n",
      );
      const keys = [...czech.matchAll(/^"(\w+)" = "([^"]+)";$/gmu)].map((match) => match[1]);
      assert.sameMembers(keys, ["NSMicrophoneUsageDescription", "NSAppleEventsUsageDescription"]);
      for (const key of keys) assert.match(builder, new RegExp(`^    ${key}: \\S`, "mu"), key);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
