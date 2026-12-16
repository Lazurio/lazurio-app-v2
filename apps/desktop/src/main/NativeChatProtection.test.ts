import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@lazurio/app-shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import { openChatProtection } from "./NativeChatProtection.ts";
import type { Keystore } from "./NodeKeys.ts";

// Only opaque handles reach the temporary directory. Assertions never print key bytes.
const fixture = Effect.gen(function* () {
  const host = yield* HostProcess.Platform;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const userData = yield* fs.makeTempDirectoryScoped();
  const directory = path.join(userData, "chat-work");
  const file = path.join(directory, "protection");
  const pending = path.join(directory, "pending");
  const sealed: string[] = [];
  const refuse = (): never => {
    throw new Error("private diagnostic");
  };
  const keystore: Keystore = {
    available: () => true,
    backend: () => (host === "linux" ? "gnome_libsecret" : undefined),
    seal: (text) => new Uint8Array([sealed.push(text)]),
    open: (bytes) => sealed[Number(bytes[0]) - 1] ?? refuse(),
  };
  const open = (changes: Partial<Keystore> = {}, platform: NodeJS.Platform = host) =>
    openChatProtection({ userData, keystore: { ...keystore, ...changes } }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
    );
  return { fs, directory, file, pending, sealed, refuse, open };
});
const run = <E>(
  check: (
    c: Effect.Success<typeof fixture>,
  ) => Effect.Effect<void, E, FileSystem.FileSystem | Path.Path>,
) => fixture.pipe(Effect.flatMap(check), Effect.scoped, Effect.provide(NodeServices.layer));
const denied = <A, E, R>(task: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const result = yield* Effect.result(task);
    assert.isTrue(result._tag === "Failure");
    if (result._tag === "Failure") {
      assert.strictEqual(String(result.failure).includes("private diagnostic"), false);
      assert.strictEqual(JSON.stringify(result.failure).includes("private diagnostic"), false);
    }
  });

describe("Chat work protection", () => {
  it.effect.each([
    "missing",
    "empty",
    "interrupted",
    "both",
    "foreign",
    "short",
    "damaged",
    "directory",
    "oversized",
  ])("preserves existing protection on %s", (condition) =>
    run((c) =>
      Effect.gen(function* () {
        yield* c.fs.makeDirectory(c.directory, { mode: 0o700 });
        if (condition === "directory") yield* c.fs.makeDirectory(c.file);
        if (condition === "interrupted" || condition === "both")
          yield* c.fs.writeFile(c.pending, new Uint8Array([1]));
        if (!["missing", "interrupted", "directory"].includes(condition)) {
          const bytes =
            condition === "empty"
              ? new Uint8Array()
              : condition === "oversized"
                ? new Uint8Array(65537)
                : new Uint8Array([1]);
          yield* c.fs.writeFile(c.file, bytes, { mode: 0o600 });
        }
        const before = yield* c.fs.readDirectory(c.directory);
        const invalid =
          condition === "foreign"
            ? btoa("a".repeat(32))
            : '{"purpose":"chat-work-v1","material":"YQ=="}';
        let reads = 0;
        yield* denied(
          c.open({
            open: () => {
              reads++;
              return condition === "damaged" ? c.refuse() : invalid;
            },
          }),
        );
        assert.strictEqual(reads, ["foreign", "short", "damaged"].includes(condition) ? 1 : 0);
        assert.strictEqual(c.sealed.length, 0);
        assert.deepStrictEqual(yield* c.fs.readDirectory(c.directory), before);
      }),
    ),
  );

  it.effect.each(["different material", "different byte", "extra byte"])(
    "withholds a new protection on inconsistent readback (%s) and preserves it for a clean start",
    (change) =>
      run(({ open, fs, file, sealed }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const other = yield* fixture;
            yield* other.open();
            let calls = 0;
            const attempt = open({
              open: () => {
                calls++;
                // Both replies have the correct purpose and length. For the file
                // faults the service returns the original even for different bytes.
                return String(
                  change === "different material" && calls === 2 ? other.sealed[0] : sealed[0],
                );
              },
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                readFile: (name) =>
                  fs.readFile(name).pipe(
                    Effect.map((bytes) => {
                      if (change === "different byte") return new Uint8Array([2]);
                      if (change === "extra byte") return new Uint8Array([...bytes, 2]);
                      return bytes;
                    }),
                  ),
              }),
            );
            yield* denied(attempt);
            assert.strictEqual(calls, change === "different material" ? 2 : 1);
            const stored = yield* fs.readFile(file);
            assert.isTrue(stored.length === 1 && stored[0] === 1);
            const next = yield* open();
            assert.strictEqual(sealed.length, 1);
            assert.isTrue(
              String(sealed[0]).includes(btoa(String.fromCharCode(...Redacted.value(next)))),
            );
          }),
        ),
      ),
  );

  it.effect("returns the same redacted Chat material without rewriting or resealing", () =>
    run(({ open, fs, file, sealed }) =>
      Effect.gen(function* () {
        const first = yield* open();
        const before = yield* fs.readFile(file);
        const again = yield* open();
        assert.isTrue(Redacted.isRedacted(again));
        assert.strictEqual(Redacted.value(first).length, 32);
        assert.isTrue(Redacted.value(first).every((v, i) => v === Redacted.value(again)[i]));
        assert.strictEqual(sealed.length, 1);
        assert.isTrue(sealed[0]?.includes("chat-work-v1") === true);
        assert.deepStrictEqual(yield* fs.readFile(file), before);
        assert.strictEqual(String(again), "<redacted>");
      }),
    ),
  );

  it.effect("keeps a genuine first start possible after an uncertain or failing keystore", () =>
    run(({ open, fs, directory, refuse }) =>
      Effect.gen(function* () {
        for (const override of [
          { available: () => false },
          { available: refuse },
          { backend: refuse },
          { seal: refuse },
          { open: refuse },
          { seal: () => new Uint8Array() },
          { open: () => "wrong" },
          ...["basic_text", "unknown", "unexpected", undefined].map((backend) => ({
            backend: () => backend,
          })),
        ]) {
          yield* denied(open({ backend: () => "gnome_libsecret", ...override }, "linux"));
          assert.isFalse(yield* fs.exists(directory));
        }
        yield* open();
      }),
    ),
  );

  it.effect(
    "keeps prior material after failure and rejects a different purpose of the same size",
    () =>
      run(({ open, fs, file, sealed, refuse }) =>
        Effect.gen(function* () {
          const first = yield* open();
          const bytes = yield* fs.readFile(file);
          yield* denied(open({ available: () => false }));
          yield* denied(open({ backend: () => "basic_text" }));
          yield* denied(open({ open: refuse }));
          yield* denied(open({ open: () => String(sealed[0]).replace("chat-work-v1", "other") }));
          const again = yield* open();
          assert.isTrue(Redacted.value(first).every((v, i) => v === Redacted.value(again)[i]));
          assert.deepStrictEqual(yield* fs.readFile(file), bytes);
          assert.strictEqual(sealed.length, 1);
        }),
      ),
  );

  it.effect("denies a second start while the exclusive creator is still writing", () =>
    run(({ open, fs }) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const first = yield* open().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            open: (path, opts) =>
              opts?.flag === "wx"
                ? Effect.gen(function* () {
                    yield* Deferred.succeed(entered, undefined);
                    yield* Deferred.await(resume);
                    return yield* fs.open(path, opts);
                  })
                : fs.open(path, opts),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(entered);
        yield* denied(open());
        yield* Deferred.succeed(resume, undefined);
        const winner = yield* Fiber.join(first);
        const again = yield* open();
        assert.isTrue(Redacted.value(winner).every((v, i) => v === Redacted.value(again)[i]));
      }),
    ),
  );

  it.effect("only one start can claim a directory both observed as absent", () =>
    run(({ open, fs, sealed }) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const late = yield* open().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            makeDirectory: (name, options) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(resume);
                return yield* fs.makeDirectory(name, options);
              }),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(entered);
        const winner = yield* open();
        yield* Deferred.succeed(resume, undefined);
        yield* denied(Fiber.join(late));
        const again = yield* open();
        assert.strictEqual(sealed.length, 2);
        assert.isTrue(Redacted.value(winner).every((v, i) => v === Redacted.value(again)[i]));
      }),
    ),
  );

  it.effect("a failed publication leaves only the original staging file on restart", () =>
    run(({ open, fs, pending, file, sealed }) =>
      Effect.gen(function* () {
        yield* denied(
          open().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              link: () => fs.link(file, pending),
            }),
          ),
        );
        const prior = yield* fs.readFile(pending);
        yield* denied(open());
        assert.isFalse(yield* fs.exists(file));
        assert.deepStrictEqual(yield* fs.readFile(pending), prior);
        assert.strictEqual(sealed.length, 1);
      }),
    ),
  );

  it.effect("keeps an unreadable file and checks service availability again after a read", () =>
    run(({ open, fs, file, directory, sealed }) =>
      Effect.gen(function* () {
        yield* open();
        yield* denied(
          open().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readFile: () => fs.readFile(directory),
            }),
          ),
        );
        let available = true;
        yield* denied(
          open({ available: () => available }).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readFile: (name) =>
                Effect.gen(function* () {
                  const bytes = yield* fs.readFile(name);
                  available = false;
                  return bytes;
                }),
            }),
          ),
        );
        assert.isFalse(available);
        assert.isTrue(yield* fs.exists(file));
        yield* open();
        assert.strictEqual(sealed.length, 1);
      }),
    ),
  );

  it.effect(
    "does not reserve a directory if the service disappears during the first round trip",
    () =>
      run(({ open, fs, directory, sealed }) =>
        Effect.gen(function* () {
          let available = true;
          yield* denied(
            open({
              available: () => available,
              open: () => {
                available = false;
                return String(sealed[0]);
              },
            }),
          );
          assert.isFalse(yield* fs.exists(directory));
          yield* open();
        }),
      ),
  );

  it.effect("refuses an extra link before opening the seal", () =>
    run(({ open, fs, file, sealed }) =>
      Effect.gen(function* () {
        yield* open();
        yield* fs.link(file, file + ".other");
        let attempts = 0;
        yield* denied(
          open({
            open: () => {
              attempts++;
              return String(sealed[0]);
            },
          }),
        );
        assert.strictEqual(attempts, 0);
        assert.strictEqual(sealed.length, 1);
      }),
    ),
  );
});
