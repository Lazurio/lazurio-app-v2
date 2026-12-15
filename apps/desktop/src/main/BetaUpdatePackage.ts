// @effect-diagnostics-next-line nodeBuiltinImport:off - Incremental SHA-512 without buffering the ZIP.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Compare descriptor and path identity at nanosecond precision.
import type * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect FileSystem.open lacks O_NOFOLLOW and O_NONBLOCK.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { selectBetaZip, type BetaZip } from "./BetaUpdatePolicy.ts";

interface Confirmation {
  readonly installation: symbol;
  readonly offer: symbol;
  readonly file: BetaZip;
}

interface PackageCheck {
  readonly cacheDir: string;
  readonly downloadedFile: unknown;
  // Opaque local identities for this installation and this offer, supplied by the host.
  readonly installation: symbol;
  readonly offer: symbol;
  readonly host: unknown;
  readonly response: unknown;
  readonly info: unknown;
  // The host invalidates this scope on any change or uncertainty, even if access returns.
  readonly invalidated: AbortSignal;
  // Return this call's exact request only after a fresh positive check for both references.
  readonly confirm: (request: Confirmation) => Promise<Confirmation | null>;
}

const same = (a: NodeFS.BigIntStats, b: NodeFS.BigIntStats) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.ctimeNs === b.ctimeNs &&
  a.mtimeNs === b.mtimeNs &&
  a.nlink === b.nlink;

const stat = (name: string) => NodeFSP.lstat(name, { bigint: true });

const confirmed = async (
  request: Confirmation,
  confirm: PackageCheck["confirm"],
  signal: AbortSignal,
) => {
  if (signal.aborted) return false;
  const lost = Promise.withResolvers<null>();
  const revoke = () => lost.resolve(null);
  signal.addEventListener("abort", revoke, { once: true });
  try {
    const answer = await Promise.race([confirm(request), lost.promise]);
    return !signal.aborted && answer === request;
  } finally {
    signal.removeEventListener("abort", revoke);
  }
};

const matches = async (handle: NodeFSP.FileHandle, file: BetaZip, signal: AbortSignal) => {
  const hash = NodeCrypto.createHash("sha512");
  const buffer = new Uint8Array(64 * 1024);
  let total = 0;
  while (!signal.aborted) {
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead === 0) return total === file.size && hash.digest("base64") === file.sha512;
    total += bytesRead;
    if (total > file.size) return false;
    hash.update(buffer.subarray(0, bytesRead));
  }
  return false;
};

// A point-in-time comparison only. No path, authorization or installer is handed out.
// A later native handoff still needs to protect against replacement and verify the signature.
export const checkBetaPackage = Effect.fn("BetaUpdatePackage.check")(function* (
  input: PackageCheck,
) {
  const path = yield* Path.Path;
  const selected = selectBetaZip(input.host, input.response, input.info);
  const { installation, offer } = input;
  if (Option.isNone(selected) || typeof installation !== "symbol" || typeof offer !== "symbol")
    return false;
  const request = Object.freeze({
    installation,
    offer,
    file: Object.freeze({ ...selected.value }),
  });
  const { cacheDir, downloadedFile, invalidated, confirm } = input;
  const pending = path.join(cacheDir, "pending");
  const expected = path.join(pending, request.file.url);
  if (!path.isAbsolute(cacheDir) || downloadedFile !== expected) return false;

  const checked = yield* Effect.tryPromise({
    try: async (cancelled) => {
      const signal = AbortSignal.any([invalidated, cancelled]);
      if (signal.aborted || (await NodeFSP.realpath(cacheDir)) !== cacheDir) return false;
      const root = await stat(cacheDir);
      if (!root.isDirectory() || (root.mode & 0o077n) !== 0n) return false;
      const directory = await stat(pending);
      if (!directory.isDirectory() || (await NodeFSP.realpath(pending)) !== pending) return false;
      const initial = await stat(expected);
      if (!initial.isFile() || initial.nlink !== 1n || initial.size !== BigInt(request.file.size)) {
        return false;
      }

      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFSP.constants;
      const handle = await NodeFSP.open(expected, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      try {
        const unchanged = async () =>
          same(initial, await handle.stat({ bigint: true })) &&
          same(initial, await stat(expected)) &&
          same(directory, await stat(pending)) &&
          same(root, await stat(cacheDir)) &&
          (await NodeFSP.realpath(pending)) === pending;
        if (!(await unchanged()) || !(await matches(handle, request.file, signal))) return false;
        return (await confirmed(request, confirm, signal)) && (await unchanged());
      } finally {
        await handle.close();
      }
    },
    catch: () => "package-check-failed" as const,
  }).pipe(Effect.orElseSucceed(() => false));
  return checked && !invalidated.aborted;
});
