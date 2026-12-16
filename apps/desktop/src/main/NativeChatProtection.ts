import * as HostProcess from "@lazurio/app-shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { Keystore } from "./NodeKeys.ts";

// A tailnet state key is bare base64. Bind the purpose inside the system seal.
const purpose = "chat-work-v1";
const material = Schema.fromJsonString(
  Schema.Struct({
    purpose: Schema.Literal(purpose),
    material: Schema.Uint8ArrayFromBase64.check(Schema.isMinLength(32), Schema.isMaxLength(32)),
  }),
);
const encode = Schema.encodeSync(material);
const decode = Schema.decodeUnknownSync(material, { onExcessProperty: "error" });
const maxSealedBytes = 64 * 1024;
const envelope = Schema.decodeUnknownSync(
  Schema.Uint8Array.check(Schema.isMinLength(1), Schema.isMaxLength(maxSealedBytes)),
);

class ProtectionUnavailable extends Schema.TaggedError<
  ProtectionUnavailable,
  { readonly brand: unique symbol }
>()("ChatProtectionUnavailable", {}) {}
const unavailable = () => new ProtectionUnavailable();

const checkService = (keystore: Keystore, platform: NodeJS.Platform) => {
  if (!keystore.available()) throw unavailable();
  const backend = keystore.backend();
  if (platform === "linux") {
    if (!backend || !["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"].includes(backend))
      throw unavailable();
  } else if ((platform !== "darwin" && platform !== "win32") || backend !== undefined)
    throw unavailable();
};

// Existing directories are read-only here, even if the seal has disappeared.
// NodeKeys.stateKey would create a replacement in that case.
export const openChatProtection = Effect.fn("NativeChatProtection.open")(function* (options: {
  readonly userData: string;
  readonly keystore: Keystore;
}) {
  const { userData, keystore } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const directory = path.join(userData, "chat-work");
  const file = path.join(directory, "protection");
  const pending = path.join(directory, "pending");
  const inspect = (name: string) =>
    fs.lstat(name).pipe(
      Effect.catchIf(
        (e) => e.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
  const syncDirectory = (name: string) =>
    platform === "win32"
      ? Effect.void
      : Effect.scoped(fs.open(name, { flag: "r" }).pipe(Effect.flatMap((folder) => folder.sync)));
  // Only the creator has an independent reference for this readback.
  let created: { readonly text: Redacted.Redacted<string>; readonly bytes: Uint8Array } | undefined;
  const existing = yield* inspect(directory);
  if (!existing) {
    // Exercise both halves before reserving the directory. A locked service
    // must not turn a future first use into a permanently incomplete one.
    created = yield* Effect.try({
      try: () => {
        checkService(keystore, platform);
        const text = encode({ purpose, material: crypto.getRandomValues(new Uint8Array(32)) });
        const bytes = new Uint8Array(envelope(keystore.seal(text)));
        if (keystore.open(bytes.slice()) !== text) throw unavailable();
        checkService(keystore, platform);
        return { text: Redacted.make(text), bytes };
      },
      catch: unavailable,
    });
    const sealed = created.bytes.slice();
    yield* fs.makeDirectory(directory, { recursive: false, mode: 0o700 });
    yield* syncDirectory(userData);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const target = yield* fs.open(pending, { flag: "wx", mode: 0o600 });
        yield* target.writeAll(sealed);
        yield* target.sync;
      }),
    );
    // Publish without replacing a concurrent file. Only this creator may
    // remove its own staging link. A partial publication stays closed.
    yield* fs.link(pending, file);
    yield* syncDirectory(directory);
    yield* fs.remove(pending);
  } else if (
    existing.type !== "Directory" ||
    (platform !== "win32" && (existing.mode & 0o077) !== 0)
  )
    return yield* unavailable();

  if (yield* inspect(pending)) return yield* unavailable();
  const info = yield* fs.lstat(file);
  if (
    info.type !== "File" ||
    Option.getOrNull(info.nlink) !== 1n ||
    Number(info.size) < 1 ||
    Number(info.size) > maxSealedBytes ||
    (platform !== "win32" && (info.mode & 0o077) !== 0)
  )
    return yield* unavailable();
  // A prior start may have ended just after removing its staging link.
  yield* syncDirectory(directory);
  yield* Effect.try({ try: () => checkService(keystore, platform), catch: unavailable });
  const bytes = yield* fs.readFile(file);
  return yield* Effect.try({
    try: () => {
      checkService(keystore, platform);
      const stored = envelope(bytes);
      if (
        created &&
        (stored.length !== created.bytes.length || !created.bytes.every((b, i) => stored[i] === b))
      )
        throw unavailable();
      const text = keystore.open(stored);
      if (created && text !== Redacted.value(created.text)) throw unavailable();
      const value = decode(text);
      checkService(keystore, platform);
      return Redacted.make(value.material);
    },
    catch: unavailable,
  });
}, Effect.mapError(unavailable));
