import * as Redacted from "effect/Redacted";
import type { NativeChatTarget } from "./NativeChatTransport.ts";

// base is the observed draft revision, or through when empty (initially zero).
// revision names the exact text, including unsaved typing. Normalizing
// that text needs a new revision. Never reuse revisions after clearing.
interface Edit {
  readonly revision: number;
  readonly text: string;
}

interface Entry extends Edit {
  readonly order: number;
  readonly entryId: string;
}

// One draft and its retired revisions per thread. The live list and its
// last accepted gesture belong to the whole assignment, even when empty.
interface ThreadText {
  readonly through: number;
  readonly lastOrder: number;
  readonly draft: Edit | null;
  readonly stash: readonly Entry[];
}

export type ChatTextRequest = { readonly threadId: string } & (
  | { readonly kind: "read" }
  | ({ readonly kind: "draft"; readonly base: number } & Edit)
  | ({ readonly kind: "stash"; readonly base: number; readonly order: number } & Edit)
  | ({ readonly kind: "take"; readonly base: number; readonly entryId: string } & Edit)
  | { readonly kind: "remove"; readonly entryId: string }
);

export type ChatTextResult =
  | {
      readonly kind: "read";
      readonly threadId: string;
      readonly value: Redacted.Redacted<ThreadText>;
    }
  | { readonly kind: "draft"; readonly threadId: string; readonly revision: number }
  | {
      readonly kind: "stash" | "take";
      readonly threadId: string;
      readonly revision: number;
      readonly entryId: string;
    }
  | { readonly kind: "remove"; readonly threadId: string; readonly entryId: string };

// One exact lookup. Session IDs, leases and attempt hashes rotate and are never storage keys.
const ownerFor = (issuer: string, target: NativeChatTarget, threadId: string) => {
  const { host, installationId, authorization } = Redacted.value(target.receipt);
  const assignment = Object.freeze({
    issuer,
    subject: host.subject,
    environmentId: host.environmentId,
    installationId,
    origin: host.origin,
    hosting: authorization.hosting,
    organization: host.organization,
    grant: host.grant,
    duration: authorization.authorization_duration,
  });
  return Redacted.make(Object.freeze({ assignment, threadId }));
};

type Owner = ReturnType<typeof ownerFor>;

// Synchronous, non-reentrant. Read only confirmed immutable snapshots.
// An unavailable read must fail, even after an uncertain write. Commit
// must atomically replace the observed version and report success only
// after durability. No default backend.
export interface ChatTextStore {
  // Read only this thread's draft and watermark, plus the assignment's
  // shared list. Commit both parts together against the observed snapshot.
  readonly read: (owner: Owner) => ThreadText;
  // "thread" includes all changes to the shared list, including removal.
  // Check version metadata only. An older stash can change the list without
  // superseding the newer draft whose acknowledgment is pending.
  readonly current: (owner: Owner, snapshot: ThreadText, part: "draft" | "thread") => boolean;
  readonly commit: (
    owner: Owner,
    previous: ThreadText,
    next: ThreadText,
  ) => "committed" | "failed" | "uncertain";
}

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const valid = (q: ChatTextRequest) => {
  if (!q.threadId.trim()) return false;
  if (q.kind === "read") return true;
  if (q.kind === "remove") return q.entryId.trim().length > 0;
  if (
    !Number.isSafeInteger(q.base) ||
    q.base < 0 ||
    q.base > q.revision ||
    !Number.isSafeInteger(q.revision) ||
    !positive(q.revision + 1)
  )
    return false;
  if (q.kind === "take") return q.entryId.trim().length > 0;
  return (
    positive(q.revision) && (q.kind === "draft" || (positive(q.order) && q.text.trim().length > 0))
  );
};

// A source revision names one edit, even if its gesture is retried.
const entryIdFor = (threadId: string, revision: number) => JSON.stringify([threadId, revision]);

// One editor per opening. Attempted orders are shared across threads of
// the same assignment, even after a refusal. Only accepted orders persist.
// Keep one predecessor per draft for this particular target attempt.
interface Replacement {
  readonly current: number;
  readonly previous: Edit | null;
}

export const makeChatTextState = () => ({
  orders: new Map<string, number>(),
  replaced: new WeakMap<NativeChatTarget["receipt"], Map<string, Replacement>>(),
});

const update = (
  s: ThreadText,
  q: Exclude<ChatTextRequest, { kind: "read" }>,
  attempted: number,
  replaced: Replacement | undefined,
): ThreadText | "failed" | "uncertain" => {
  const { draft, stash, through } = s;
  if (q.kind === "take" || q.kind === "remove") {
    const entry = stash.find((e) => e.entryId === q.entryId);
    // No unbounded receipt history. Reload rather than claiming a past move.
    if (!entry) return "uncertain";
    const remaining = Object.freeze(stash.filter((e) => e !== entry));
    if (q.kind === "remove") return Object.freeze({ ...s, stash: remaining });
    const revision = draft?.revision ?? through;
    if (
      q.base !== revision ||
      q.revision < revision ||
      (q.revision === revision && q.text !== (draft?.text ?? ""))
    )
      return "failed";
    const text = q.text.length > 0 ? q.text + "\n\n" + entry.text : entry.text;
    return Object.freeze({
      ...s,
      stash: remaining,
      through: q.revision,
      draft: Object.freeze({ revision: q.revision + 1, text }),
    });
  }

  const { revision, text } = q;
  const same = draft?.revision === revision;
  const older = draft !== null && revision < draft.revision;
  if (same && draft.text !== text) return "failed";
  const stale = older ? q.base < through : !same && q.base !== (draft?.revision ?? through);
  if (q.kind === "draft") {
    if (stale || older || revision <= through) return "failed";
    return same ? s : Object.freeze({ ...s, draft: Object.freeze({ revision, text }) });
  }

  const entryId = entryIdFor(q.threadId, revision);
  const existing = stash.find((e) => e.entryId === entryId);
  if (existing) return existing.order === q.order && existing.text === text ? s : "failed";
  // A single editor numbers gestures before waiting. A late or reused number
  // cannot establish a new entry. Keep the edit for an explicit new gesture.
  if (
    stale ||
    q.order <= Math.max(attempted, s.lastOrder) ||
    revision <= through ||
    stash.length >= 100
  )
    return "failed";
  if (older) {
    // A delayed save can name the displaced draft or unsaved typing
    // between edits. Anything further back requires a fresh edit.
    if (replaced?.current !== draft.revision) return "failed";
    const previous = replaced.previous;
    if (
      previous &&
      (revision < previous.revision || (revision === previous.revision && text !== previous.text))
    )
      return "failed";
  }
  const entry = Object.freeze({ entryId, revision, text, order: q.order });
  return Object.freeze({
    draft: older ? draft : null,
    // Clearing is a new revision, even if the draft was already empty.
    through: older ? revision : revision + 1,
    lastOrder: q.order,
    stash: Object.freeze([entry, ...stash]),
  });
};

// Called only inside the opening's synchronous apply. Never expose the owner
// or a store handle to the consumer, even when a write is replayed.
export const applyChatText = (
  store: ChatTextStore,
  issuer: string,
  target: NativeChatTarget,
  request: ChatTextRequest,
  state: ReturnType<typeof makeChatTextState>,
) => {
  const { threadId, kind } = request;
  if (!valid(request)) return "failed" as const;
  const owner = ownerFor(issuer, target, threadId);
  let attempted = 0;
  if (kind === "stash") {
    const key = JSON.stringify(Redacted.value(owner).assignment);
    attempted = state.orders.get(key) ?? 0;
    if (request.order > attempted) state.orders.set(key, request.order);
  }
  let snapshot: ThreadText;
  try {
    snapshot = store.read(owner);
  } catch {
    return "failed" as const;
  }
  if (kind === "read") {
    return {
      owner,
      snapshot,
      result: Object.freeze({ kind, threadId, value: Redacted.make(snapshot) }),
    };
  }
  const replacements = state.replaced.get(target.receipt);
  const next = update(snapshot, request, attempted, replacements?.get(threadId));
  if (typeof next === "string") return next;
  if (next !== snapshot) {
    try {
      const status = store.commit(owner, snapshot, next);
      if (status !== "committed") return status;
    } catch {
      return "uncertain" as const;
    }
    if (kind === "draft") {
      const byThread = replacements ?? new Map<string, Replacement>();
      byThread.set(threadId, { current: request.revision, previous: snapshot.draft });
      state.replaced.set(target.receipt, byThread);
    } else if (kind === "take" || (kind === "stash" && !next.draft)) {
      replacements?.delete(threadId);
    }
  }
  const receipt: ChatTextResult =
    kind === "remove"
      ? { kind, threadId, entryId: request.entryId }
      : kind === "draft"
        ? { kind, threadId, revision: request.revision }
        : kind === "take"
          ? { kind, threadId, revision: request.revision + 1, entryId: request.entryId }
          : {
              kind,
              threadId,
              revision: request.revision,
              entryId: entryIdFor(threadId, request.revision),
            };
  return { owner, snapshot: next, result: Object.freeze(receipt) };
};
