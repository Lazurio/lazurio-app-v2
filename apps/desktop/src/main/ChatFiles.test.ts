// @effect-diagnostics-next-line nodeBuiltinImport:off - Exercise exclusive file creation and inspect the resulting files synchronously.
import * as NodeFS from "node:fs";
// Private temporary directories for SQLite.
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Use native paths for the test files.
import * as NodePath from "node:path";
// Exercise real connections and inject failures around close.
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { makeChatFiles } from "./ChatFiles.ts";
import type { ChatTextStore } from "./NativeChatText.ts";

type Owner = Parameters<ChatTextStore["read"]>[0];
const owner = (subject: string, environmentId: string): Owner =>
  Redacted.make({
    assignment: {
      issuer: "example",
      subject,
      environmentId,
      installationId: "one",
      origin: "https://chat.example",
      hosting: "example",
      organization: null,
      grant: "assignee",
      duration: "duration",
    },
    threadId: "same",
  });
const x = owner("a", "x");
const y = owner("a", "y");
const other = owner("b", "x");
const text = "Příliš žluťoučký 🦉\r\n\t  ";
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const fail = (): never => {
  throw new Error("fixture fault");
};

const fixture = () => {
  const dir = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "chat-files-"));
  const root = dir.path;
  const path = NodePath.join(root, "ax", "text.db");
  const connections: NodeSqlite.DatabaseSync[] = [];
  const attempts: string[] = [];
  const faults = { close: "", stage: "", beforeClaim: () => {} };
  const make = () =>
    makeChatFiles({
      root,
      fs: {
        ...NodeFS,
        mkdirSync(path, options) {
          faults.beforeClaim();
          NodeFS.mkdirSync(path, options);
        },
      },
      syncDirectory(folder) {
        if (faults.stage === "sync" && folder !== root) fail();
      },
      address(who) {
        const { assignment, threadId } = Redacted.value(who);
        return { slot: assignment.subject + assignment.environmentId, thread: threadId };
      },
      connect(file) {
        const db = new NodeSqlite.DatabaseSync(file);
        connections.push(db);
        const close = db.close.bind(db);
        db.close = () => {
          const slot = NodePath.basename(NodePath.dirname(file));
          attempts.push(slot);
          if (slot === "ax" && faults.close === "before") fail();
          if (slot === "ax" && faults.close === "noop") return;
          close();
          if (slot === "ax" && faults.close === "after") fail();
        };
        return db;
      },
      // Synthetic rows only. The file owner has no default codec.
      rows(slot) {
        if (slot === "ax" && faults.stage === "setup") fail();
        return {
          seal(value, row) {
            if (faults.stage === "write" && row.startsWith("draft:")) fail();
            if (slot === "ax" && faults.stage === "initialize") fail();
            return Buffer.from(JSON.stringify(value));
          },
          open(bytes) {
            if (slot === "ax" && faults.stage === "read") fail();
            return decode(Buffer.from(bytes).toString());
          },
        };
      },
    });
  return {
    make,
    path,
    faults,
    attempts,
    connections,
    [Symbol.dispose]() {
      faults.close = "";
      for (const db of connections) if (db.isOpen) db.close();
      dir.remove();
    },
  };
};

const save = (store: ChatTextStore, who: Owner, revision: number, body = text) => {
  const previous = store.read(who);
  const next = { ...previous, draft: { revision, text: body } };
  assert.equal(store.commit(who, previous, next), "committed");
  return next;
};

describe("Chat file lifetime", () => {
  it("reopens only the confirmed text for each account and assignment", () => {
    using f = fixture();
    const a = f.make();
    const first = save(a.store, x, 1);
    const independent = save(a.store, y, 1, "other  ");
    assert.lengthOf(f.connections, 2);
    a.dispose();
    const b = f.make();
    assert.isNull(b.store.read(other).draft);
    const theirs = save(b.store, other, 1, "B 🟢\n    ");
    b.dispose();
    const back = f.make();
    assert.deepEqual(back.store.read(x), first);
    const newer = save(back.store, x, 2, text + "!   ");
    assert.equal(back.store.commit(x, first, first), "failed");
    back.dispose();
    const check = f.make();
    assert.deepEqual(check.store.read(x), newer);
    assert.deepEqual(check.store.read(y), independent);
    assert.deepEqual(check.store.read(other), theirs);
    check.dispose();
    assert.isTrue(f.connections.every((db) => !db.isOpen));
  });

  it("preserves the previous revision through a failed write and a missing file on return", () => {
    using f = fixture();
    const a = f.make();
    const previous = save(a.store, x, 1);
    f.faults.stage = "write";
    const next = { ...previous, draft: { revision: 2, text: "unconfirmed" } };
    assert.equal(a.store.commit(x, previous, next), "failed");
    a.dispose();
    const back = f.make();
    const moved = f.path + ".saved";
    NodeFS.renameSync(f.path, moved);
    assert.throws(() => back.store.read(x));
    assert.isFalse(NodeFS.existsSync(f.path));
    assert.lengthOf(f.connections, 1);
    NodeFS.renameSync(moved, f.path);
    assert.deepEqual(back.store.read(x), previous);
    back.dispose();
  });

  it("requires a single opaque directory name before claiming a file", () => {
    using f = fixture();
    const a = f.make();
    assert.throws(() => a.store.read(owner("./", "ax")));
    assert.lengthOf(f.connections, 0);
    a.dispose();
  });

  it("loses an exclusive creation race without opening the winner's database", () => {
    using f = fixture();
    const loser = f.make();
    f.faults.beforeClaim = () => {
      f.faults.beforeClaim = () => {};
      const winner = f.make();
      save(winner.store, x, 1);
      winner.dispose();
    };
    assert.throws(() => loser.store.read(x));
    assert.lengthOf(f.connections, 1);
    assert.deepEqual(loser.store.read(x).draft, { revision: 1, text });
    loser.dispose();
  });

  it("leaves a missing, empty or unfinished file in a claimed directory alone", () => {
    using f = fixture();
    NodeFS.mkdirSync(NodePath.dirname(f.path));
    const a = f.make();
    assert.throws(() => a.store.read(x));
    assert.isFalse(NodeFS.existsSync(f.path));
    for (const body of ["", "unfinished"]) {
      NodeFS.writeFileSync(f.path, body);
      assert.throws(() => a.store.read(x));
      assert.equal(NodeFS.readFileSync(f.path, "utf8"), body);
    }
    a.dispose();
  });

  it.each(["before", "after", "noop"])("retires every file even if close fails (%s)", (fault) => {
    using f = fixture();
    const a = f.make();
    const old = save(a.store, x, 1);
    save(a.store, y, 1);
    f.faults.close = fault;
    assert.throws(() => a.dispose());
    assert.deepEqual(f.attempts, ["ax", "ay"]);
    assert.isFalse(f.connections[1]?.isOpen);
    assert.throws(() => a.store.read(y));
    assert.throws(() => a.store.current(x, old, "draft"));
    assert.throws(() => a.store.commit(x, old, old));
    if (fault !== "after") assert.throws(() => a.dispose());
    f.faults.close = "";
    a.dispose();
    a.dispose();
    assert.isFalse(f.connections[0]?.isOpen);
    assert.lengthOf(f.attempts, fault === "after" ? 2 : 4);
    assert.throws(() => a.store.read(x));
    assert.lengthOf(f.connections, 2);
  });

  it.each(["before", "after"])("keeps X unavailable until explicit release (%s)", (fault) => {
    using f = fixture();
    const a = f.make();
    const old = save(a.store, x, 1);
    save(a.store, y, 1);
    f.faults.close = fault;
    assert.throws(() => a.release("ax"));
    assert.throws(() => a.store.read(x));
    assert.throws(() => a.store.current(x, old, "draft"));
    assert.throws(() => a.store.commit(x, old, old));
    save(a.store, y, 2, "newer!");
    assert.deepEqual(f.attempts, ["ax"]);
    assert.lengthOf(f.connections, 2);
    f.faults.close = "";
    a.release("ax");
    assert.throws(() => a.store.current(x, old, "draft"));
    assert.deepEqual(a.store.read(x), old);
    assert.isFalse(a.store.current(x, old, "draft"));
    assert.equal(a.store.read(y).draft?.text, "newer!");
    a.dispose();
  });

  it.each(["setup", "initialize", "sync", "read"])(
    "retains the connection if cleanup fails during %s",
    (stage) => {
      using f = fixture();
      const a = f.make();
      if (stage === "read") save(a.store, x, 1);
      f.faults.stage = stage;
      f.faults.close = "before";
      assert.throws(() => a.store.read(x));
      f.faults.stage = "";
      assert.throws(() => a.store.read(x));
      assert.lengthOf(f.connections, 1);
      assert.deepEqual(f.attempts, ["ax"]);
      assert.throws(() => a.release("ax"));
      save(a.store, y, 1);
      f.faults.close = "";
      a.release("ax");
      assert.isFalse(f.connections[0]?.isOpen);
      const bytes = NodeFS.readFileSync(f.path);
      if (stage === "read") assert.deepEqual(a.store.read(x).draft, { revision: 1, text });
      else if (stage === "sync") assert.isNull(a.store.read(x).draft);
      else {
        assert.throws(() => a.store.read(x));
        assert.throws(() => a.store.read(x));
      }
      assert.deepEqual(NodeFS.readFileSync(f.path), bytes);
      a.dispose();
    },
  );
});
