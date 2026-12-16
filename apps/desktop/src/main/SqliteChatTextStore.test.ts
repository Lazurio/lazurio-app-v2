// SQLite has no Effect equivalent for these synchronous, in-memory transaction tests.
import * as NodeSqlite from "node:sqlite";
import { assert, describe, it } from "@effect/vitest";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { ChatTextStore } from "./NativeChatText.ts";
import { initializeChatTextStore, makeSqliteChatTextStore } from "./SqliteChatTextStore.ts";

type Owner = Parameters<ChatTextStore["read"]>[0];
const owner = (threadId: string): Owner =>
  Redacted.make({
    assignment: {
      issuer: "example",
      subject: "sample",
      environmentId: "X",
      installationId: "one",
      origin: "https://chat.example",
      hosting: "example",
      organization: null,
      grant: "assignee",
      duration: "duration",
    },
    threadId,
  });
const a = owner("A");
const b = owner("B");
const text = "  Příliš žluťoučký 🦉\r\n\t🧑‍💻  ";
const draft = { revision: 1, text };
const entry = { ...draft, order: 1, entryId: JSON.stringify(["A", 1]) };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

// An in-memory test stand-in. Only the caller supplies the protected row format.
const fixture = (db: NodeSqlite.DatabaseSync) => {
  const opened: string[] = [];
  const file = {
    db,
    seal: encode,
    open(bytes: Uint8Array, row: string) {
      opened.push(row);
      return decode(Buffer.from(bytes).toString());
    },
  };
  const connect = () =>
    makeSqliteChatTextStore((who) => ({ file, thread: Redacted.value(who).threadId }));
  const store = connect();
  const seed = () => {
    initializeChatTextStore(file);
    const empty = store.read(a);
    const saved = { ...empty, draft };
    assert.equal(store.commit(a, empty, saved), "committed");
    const next = { ...saved, draft: null, through: 2, stash: [entry], lastOrder: 1 };
    assert.equal(store.commit(a, saved, next), "committed");
    return next;
  };
  return { file, store, connect, seed, opened };
};

describe("SQLite Chat text", () => {
  it("rejects a retired draft even if both parts still decode", () => {
    using db = new NodeSqlite.DatabaseSync(":memory:");
    const { store, seed } = fixture(db);
    seed();
    db.prepare("UPDATE drafts SET body=?").run(encode({ through: 2, draft }));
    assert.throws(() => store.read(a));
  });

  it("only initializes explicitly and rolls back an interrupted first setup", () => {
    using db = new NodeSqlite.DatabaseSync(":memory:");
    const { file, store } = fixture(db);
    assert.throws(() => store.read(a));
    assert.throws(() =>
      initializeChatTextStore({
        ...file,
        seal: () => {
          throw new Error("unavailable");
        },
      }),
    );
    assert.isFalse(db.isTransaction);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema").all(), []);
    assert.throws(() => store.read(a));
    db.exec("CREATE TABLE unrelated(n INTEGER)");
    assert.throws(() => initializeChatTextStore(file));
    assert.throws(() => store.read(a));
  });

  it("never repairs a missing list, an invalid envelope or an unavailable connection", () => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    const { file, store, seed } = fixture(db);
    const snapshot = seed();
    assert.throws(() => initializeChatTextStore(file));
    assert.deepEqual(store.read(a), snapshot);
    db.exec("UPDATE shared SET body=x'00'");
    assert.throws(() => store.read(a));
    db.exec("DELETE FROM shared");
    assert.throws(() => store.read(b));
    assert.equal(store.commit(a, snapshot, { ...snapshot, stash: [] }), "failed");
    assert.throws(() => initializeChatTextStore(file));
    db.close();
    assert.throws(() => store.read(a));
  });

  it("rejects inconsistent ordering and duplicate entries", () => {
    using db = new NodeSqlite.DatabaseSync(":memory:");
    const { store, seed } = fixture(db);
    seed();
    for (const invalid of [
      { lastOrder: 0, stash: [entry] },
      { lastOrder: 2, stash: [{ ...entry, order: 2 }, entry] },
      { lastOrder: 1, stash: [{ ...entry, revision: 2 }] },
    ]) {
      db.prepare("UPDATE shared SET body=?").run(encode(invalid));
      assert.throws(() => store.read(b));
    }
  });

  it.each(["take", "remove"])(
    "invalidates earlier snapshots after %s at the same gesture order",
    (change) => {
      using db = new NodeSqlite.DatabaseSync(":memory:");
      const { store, seed, opened, connect } = fixture(db);
      seed();
      const p = store.read(a);
      const saved = { ...p, draft: { revision: 3, text } };
      assert.equal(store.commit(a, p, saved), "committed");
      const first = store.read(a);
      const second = store.read(a);
      opened.length = 0;
      const before = store.read(b);
      assert.deepEqual(opened, ["list"]);
      const next = { ...before, stash: [], draft: change === "take" ? draft : null };
      assert.equal(store.commit(b, before, next), "committed");
      opened.length = 0;
      for (const s of [first, second, saved]) {
        assert.isFalse(store.current(a, s, "thread"));
        assert.isTrue(store.current(a, s, "draft"));
        assert.equal(store.commit(a, s, { ...s, draft: { revision: 4, text } }), "failed");
      }
      assert.isFalse(store.current(b, saved, "draft"));
      assert.isTrue(store.current(b, next, "thread"));
      assert.deepEqual(opened, []);
      const reopened = connect();
      assert.deepEqual(reopened.read(a), { ...saved, stash: [] });
      assert.deepEqual(reopened.read(b), next);
    },
  );

  it("preserves a newer draft against an old take and rejects another store's snapshot", () => {
    using db = new NodeSqlite.DatabaseSync(":memory:");
    const { store, seed, connect } = fixture(db);
    seed();
    const old = store.read(b);
    const saved = { ...old, draft };
    assert.equal(store.commit(b, store.read(b), saved), "committed");
    assert.isFalse(store.current(b, old, "draft"));
    assert.isFalse(connect().current(b, saved, "thread"));
    assert.equal(store.commit(b, old, { ...old, draft, stash: [] }), "failed");
    assert.deepEqual(store.read(b), saved);
    assert.deepEqual(store.read(a).stash, [entry]);
  });

  it("keeps the edit acknowledgment when only an older edit is retired", () => {
    using db = new NodeSqlite.DatabaseSync(":memory:");
    const { file, store } = fixture(db);
    initializeChatTextStore(file);
    const old = store.read(a);
    const saved = { ...old, draft: { revision: 2, text } };
    assert.equal(store.commit(a, old, saved), "committed");
    const updated = { ...saved, through: 1, lastOrder: 1, stash: [entry] };
    assert.equal(store.commit(a, saved, updated), "committed");
    assert.isTrue(store.current(a, saved, "draft"));
    assert.isFalse(store.current(a, saved, "thread"));
    assert.deepEqual(store.read(a), updated);
  });

  it("withholds acknowledgment on a COMMIT error and reads the confirmed state again", () => {
    using db = new NodeSqlite.DatabaseSync(":memory:");
    const { store, seed } = fixture(db);
    seed();
    const old = store.read(b);
    const moved = { ...old, draft, stash: [] };
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE pending(id INTEGER REFERENCES shared(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER deferFailure AFTER UPDATE ON shared BEGIN INSERT INTO pending VALUES(2); END;`);
    assert.equal(store.commit(b, old, moved), "uncertain");
    assert.isFalse(db.isTransaction);
    assert.isFalse(store.current(b, moved, "thread"));
    assert.deepEqual(store.read(b), old);
  });

  it("rolls back both parts on a list failure and preserves the exact text on a fresh move", () => {
    using db = new NodeSqlite.DatabaseSync(":memory:");
    const { store, seed, connect } = fixture(db);
    seed();
    const old = store.read(b);
    const moved = { ...old, draft, stash: [] };
    db.exec(
      "CREATE TEMP TRIGGER stop BEFORE UPDATE ON shared BEGIN SELECT RAISE(ABORT,'stop'); END",
    );
    assert.equal(store.commit(b, old, moved), "failed");
    assert.isFalse(db.isTransaction);
    assert.deepEqual(connect().read(b), old);
    assert.isFalse(store.current(b, moved, "thread"));
    db.exec("DROP TRIGGER stop");
    assert.equal(store.commit(b, store.read(b), moved), "committed");
    assert.deepEqual(connect().read(b), moved);
    assert.isTrue(Object.isFrozen(store.read(b).draft));
  });
});
