// Type only. The caller owns the synchronous SQLite connection.
import type * as NodeSqlite from "node:sqlite";
import * as Schema from "effect/Schema";
import type { ChatTextStore } from "./NativeChatText.ts";

type Owner = Parameters<ChatTextStore["read"]>[0];
type Snapshot = ReturnType<ChatTextStore["read"]>;
type Body = Pick<Snapshot, "draft" | "through"> | Pick<Snapshot, "stash" | "lastOrder">;

// The host owns one stable, durable connection per verified assignment, its
// lifetime, opaque thread addresses and protection bound to the file and row.
interface File {
  readonly db: NodeSqlite.DatabaseSync;
  readonly seal: (value: Body, row: string, version: string, edit: string) => Uint8Array;
  readonly open: (bytes: Uint8Array, row: string, version: string, edit: string) => unknown;
}
interface Address {
  readonly file: File;
  readonly thread: string;
}

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const edit = { revision: positive, text: Schema.String };
const strict = { onExcessProperty: "error" } as const;
const draftOf = Schema.decodeUnknownSync(
  Schema.Struct({
    through: count,
    draft: Schema.NullOr(Schema.Struct(edit)),
  }),
  strict,
);
const listOf = Schema.decodeUnknownSync(
  Schema.Struct({
    lastOrder: count,
    stash: Schema.Array(
      Schema.Struct({ ...edit, entryId: Schema.NonEmptyString, order: positive }),
    ).check(Schema.isMaxLength(100)),
  }),
  strict,
);
const idOf = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Tuple([Schema.NonEmptyString, positive])),
);
// Opaque SQLite row versions, independent of user revisions and gesture order.
const token = Schema.String.check(Schema.isPattern(/^[0-9A-F]{32}$/u));
const versionOf = Schema.decodeUnknownSync(Schema.Struct({ v: token }));
const fresh = (db: NodeSqlite.DatabaseSync) =>
  versionOf(db.prepare("SELECT hex(randomblob(16)) AS v").get()).v;
const meta = { list: token, version: Schema.NullOr(token), edit: Schema.NullOr(token) };
const versions = Schema.decodeUnknownSync(Schema.Struct(meta));
const rowOf = Schema.decodeUnknownSync(
  Schema.Struct({ ...meta, items: Schema.Uint8Array, body: Schema.NullOr(Schema.Uint8Array) }),
);
const fields = "l.v AS list,d.v AS version,d.e AS edit";
const source = " FROM shared l LEFT JOIN drafts d ON d.t=? WHERE l.id=1";

const readList = (file: File, bytes: Uint8Array, version: string) => {
  const { lastOrder, stash } = listOf(file.open(bytes, "list", version, ""));
  const seen = new Set<string>();
  let previous = Infinity;
  for (const item of stash) {
    const [thread, revision] = idOf(item.entryId);
    if (
      !thread.trim() ||
      !item.text.trim() ||
      revision !== item.revision ||
      item.entryId !== JSON.stringify([thread, revision]) ||
      seen.has(item.entryId) ||
      item.order > lastOrder ||
      item.order >= previous
    )
      throw new Error("Invalid Chat list");
    seen.add(item.entryId);
    previous = item.order;
    Object.freeze(item);
  }
  return { lastOrder, stash: Object.freeze(stash) };
};

// Only for a caller-proven fresh database acquired exclusively. The owner
// must distinguish interrupted creation from first use across restarts.
// Opening an existing database never initializes or repairs it.
export const initializeChatTextStore = (file: File) => {
  const { db } = file;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get())
      throw new Error("Expected a new Chat database");
    db.exec(`CREATE TABLE shared(id INTEGER PRIMARY KEY CHECK(id=1),v TEXT NOT NULL,body BLOB NOT NULL) STRICT;
      CREATE TABLE drafts(t TEXT PRIMARY KEY,v TEXT NOT NULL,e TEXT NOT NULL,body BLOB NOT NULL) STRICT;`);
    const list = fresh(db);
    const bytes = file.seal({ lastOrder: 0, stash: [] }, "list", list, "");
    db.prepare("INSERT INTO shared VALUES(1,?,?)").run(list, bytes);
    db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
};

export const makeSqliteChatTextStore = (locate: (owner: Owner) => Address): ChatTextStore => {
  // A read and a later acknowledgment can refer to distinct observations of
  // the same thread. Neither the thread ID nor lastOrder identifies a snapshot.
  const stamps = new WeakMap<Snapshot, Address & ReturnType<typeof versions>>();
  const matches = ({ file, thread }: Address, snapshot: Snapshot, part: "draft" | "thread") => {
    const stamp = stamps.get(snapshot);
    if (!stamp) return false;
    if (stamp.file !== file || stamp.thread !== thread) return false;
    const row = versions(file.db.prepare("SELECT " + fields + source).get(thread));
    return (
      row.edit === stamp.edit &&
      (part === "draft" || (row.version === stamp.version && row.list === stamp.list))
    );
  };
  return {
    read(owner) {
      const { file, thread } = locate(owner);
      if (file.db.isTransaction) throw new Error("Uncommitted Chat data");
      const row = rowOf(
        file.db
          .prepare("SELECT " + fields + ",l.body AS items,d.body AS body" + source)
          .get(thread),
      );
      const shared = readList(file, row.items, row.list);
      let own: Pick<Snapshot, "through" | "draft"> = { through: 0, draft: null };
      if (row.body !== null) {
        if (!row.version || !row.edit) throw new Error("Missing Chat draft version");
        own = draftOf(file.open(row.body, "draft:" + thread, row.version, row.edit));
        if (own.draft && own.draft.revision <= own.through) throw new Error("Retired Chat draft");
      } else if (row.version !== null || row.edit !== null) throw new Error("Missing Chat draft");
      const snapshot = Object.freeze({
        ...shared,
        through: own.through,
        draft: own.draft && Object.freeze(own.draft),
      });
      stamps.set(snapshot, { file, thread, list: row.list, version: row.version, edit: row.edit });
      return snapshot;
    },
    current(owner, snapshot, part) {
      const address = locate(owner);
      return !address.file.db.isTransaction && matches(address, snapshot, part);
    },
    commit(owner, previous, next) {
      const stamp = stamps.get(previous);
      if (!stamp) return "failed";
      const { file, thread } = locate(owner);
      const { db } = file;
      if (file !== stamp.file || thread !== stamp.thread || db.isTransaction) return "failed";
      let publishing = false;
      try {
        db.exec("BEGIN IMMEDIATE");
        if (!matches({ file, thread }, previous, "thread")) return "failed";
        const updated = { ...stamp };
        if (previous.draft !== next.draft || previous.through !== next.through) {
          const version = fresh(db);
          // Retiring an earlier edit may advance through without replacing the draft.
          const editVersion =
            previous.draft === next.draft && stamp.edit !== null ? stamp.edit : version;
          const bytes = file.seal(
            { through: next.through, draft: next.draft },
            "draft:" + thread,
            version,
            editVersion,
          );
          const saved = db
            .prepare(`INSERT INTO drafts VALUES(?,?,?,?)
            ON CONFLICT(t) DO UPDATE SET v=excluded.v,e=excluded.e,body=excluded.body`)
            .run(thread, version, editVersion, bytes);
          if (saved.changes !== 1) return "failed";
          updated.version = version;
          updated.edit = editVersion;
        }
        if (previous.stash !== next.stash) {
          const list = fresh(db);
          const bytes = file.seal(
            { lastOrder: next.lastOrder, stash: next.stash },
            "list",
            list,
            "",
          );
          if (db.prepare("UPDATE shared SET v=?,body=? WHERE id=1").run(list, bytes).changes !== 1)
            return "failed";
          updated.list = list;
        }
        publishing = true;
        db.exec("COMMIT");
        stamps.set(next, updated);
        return "committed";
      } catch {
        return publishing ? "uncertain" : "failed";
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
      }
    },
  };
};
