// @effect-diagnostics-next-line nodeBuiltinImport:off - Synchronous exclusive creation inside a ChatTextStore read.
import type * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Native paths under the private root supplied by the host.
import * as NodePath from "node:path";

import type { ChatTextStore } from "./NativeChatText.ts";
import { initializeChatTextStore, makeSqliteChatTextStore } from "./SqliteChatTextStore.ts";

type File = Parameters<typeof initializeChatTextStore>[0];
type Owner = Parameters<ChatTextStore["read"]>[0];

interface Services {
  readonly root: string;
  readonly fs: Pick<typeof NodeFS, "lstatSync" | "writeFileSync"> & {
    readonly mkdirSync: (path: string, options: { mode: number; recursive: false }) => void;
  };
  readonly syncDirectory: (directory: string) => void;
  readonly address: (owner: Owner) => { readonly slot: string; readonly thread: string };
  readonly rows: (slot: string) => Pick<File, "seal" | "open">;
  // Transfer ownership on return. A throwing factory must retain no connection.
  readonly connect: (path: string) => File["db"];
}

// One verified document, synchronous and non-reentrant. The host owns the
// private root exclusively, supplies stable opaque addresses and must finish
// cleanup before handing a file to another owner. Only read may open a file.
export const makeChatFiles = (services: Services) => {
  const { root, fs, address, syncDirectory } = services;
  const files = new Map<string, { db: File["db"]; file: File | undefined }>();
  let disposed = false;

  // Retire before calling close. A throw even after close leaves a cleanup-only
  // entry. An explicit retry checks isOpen before trying to close it again.
  const release = (slot: string) => {
    const entry = files.get(slot);
    if (!entry) return;
    entry.file = undefined;
    try {
      if (entry.db.isOpen) entry.db.close();
      if (!entry.db.isOpen) {
        files.delete(slot);
        return;
      }
    } catch {
      // Keep the handle and withhold the underlying file diagnostic.
    }
    throw new Error("Chat file cleanup incomplete");
  };

  const open = (slot: string) => {
    if (!NodePath.isAbsolute(root) || !/^[a-z0-9_-]+$/u.test(slot))
      throw new Error("Invalid Chat file slot");
    const dir = NodePath.join(root, slot);
    const path = NodePath.join(dir, "text.db");
    const seen = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (seen === undefined) {
      // Only the winner may initialize. A missing entire directory cannot
      // distinguish first use from loss without independent evidence.
      fs.mkdirSync(dir, { mode: 0o700, recursive: false });
      syncDirectory(root);
      fs.writeFileSync(path, new Uint8Array(), { flag: "wx", mode: 0o600 });
    } else {
      if (!seen.isDirectory()) throw new Error("Chat directory unavailable");
      const existing = fs.lstatSync(path);
      if (!existing.isFile() || existing.size === 0) throw new Error("Chat file unavailable");
    }
    const db = services.connect(path);
    files.set(slot, { db, file: undefined });
    db.exec("PRAGMA synchronous=EXTRA; PRAGMA temp_store=MEMORY");
    const file = { db, ...services.rows(slot) };
    if (seen === undefined) {
      initializeChatTextStore(file);
      syncDirectory(dir);
    }
    files.set(slot, { db, file });
  };

  const adapter = makeSqliteChatTextStore((owner) => {
    if (disposed) throw new Error("Chat owner disposed");
    const { slot, thread } = address(owner);
    const file = files.get(slot)?.file;
    if (!file) throw new Error("Chat file unavailable");
    return { file, thread };
  });
  const store: ChatTextStore = {
    ...adapter,
    read(owner) {
      if (disposed) throw new Error("Chat owner disposed");
      const { slot } = address(owner);
      const entry = files.get(slot);
      if (entry && !entry.file) throw new Error("Chat file cleanup incomplete");
      try {
        if (!entry) open(slot);
        return adapter.read(owner);
      } catch {
        release(slot);
        throw new Error("Chat file unavailable");
      }
    },
  };
  const dispose = () => {
    disposed = true;
    for (const slot of files.keys()) {
      try {
        release(slot);
      } catch {
        // Finish the other slots even when this connection is still pending.
      }
    }
    if (files.size) throw new Error("Chat file cleanup incomplete");
  };
  return { store, release, dispose };
};
