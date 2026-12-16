import * as Redacted from "effect/Redacted";
import type { NativeChatTarget } from "./NativeChatTransport.ts";

interface Edit {
  readonly revision: number;
  readonly text: string;
}

interface Entry extends Edit {
  readonly entryId: string;
}

interface ThreadText {
  readonly draft: Edit | null;
  readonly stash: readonly Entry[];
}

export type ChatTextRequest = { readonly threadId: string } & (
  | { readonly kind: "read" }
  | ({ readonly kind: "draft" } & Edit)
  | ({ readonly kind: "stash" } & Entry)
);

export type ChatTextResult =
  | {
      readonly kind: "read";
      readonly threadId: string;
      readonly value: Redacted.Redacted<ThreadText>;
    }
  | { readonly kind: "draft"; readonly threadId: string; readonly revision: number }
  | {
      readonly kind: "stash";
      readonly threadId: string;
      readonly revision: number;
      readonly entryId: string;
    };

// One exact lookup. Session IDs, leases and attempt hashes rotate and are never storage keys.
const ownerFor = (issuer: string, target: NativeChatTarget, threadId: string) => {
  const { host, installationId, authorization } = Redacted.value(target.receipt);
  return Redacted.make(
    Object.freeze({
      issuer,
      subject: host.subject,
      environmentId: host.environmentId,
      installationId,
      origin: host.origin,
      hosting: authorization.hosting,
      organization: host.organization,
      grant: host.grant,
      duration: authorization.authorization_duration,
      threadId,
    }),
  );
};

type Owner = ReturnType<typeof ownerFor>;

// Synchronous, non-reentrant. Read only confirmed immutable snapshots.
// An unavailable read must fail, even after an uncertain write. Commit
// must atomically replace the observed version and report success only
// after durability. No default backend.
export interface ChatTextStore {
  readonly read: (owner: Owner) => ThreadText;
  // Check version metadata only. An older stash can change the list without
  // superseding the newer draft whose acknowledgment is pending.
  readonly current: (owner: Owner, snapshot: ThreadText, part: "draft" | "thread") => boolean;
  readonly commit: (
    owner: Owner,
    previous: ThreadText,
    next: ThreadText,
  ) => "committed" | "failed" | "uncertain";
}

const update = (previous: ThreadText, request: Exclude<ChatTextRequest, { kind: "read" }>) => {
  const { revision, text } = request;
  const { draft, stash } = previous;
  if (request.kind === "draft") {
    if (stash.some((entry) => entry.revision >= revision) || (draft && draft.revision > revision))
      return undefined;
    if (draft?.revision === revision) return draft.text === text ? previous : undefined;
    return Object.freeze({ draft: Object.freeze({ revision, text }), stash });
  }
  const existing = stash.find(
    (entry) => entry.entryId === request.entryId || entry.revision === revision,
  );
  if (existing) {
    return existing.entryId === request.entryId &&
      existing.revision === revision &&
      existing.text === text
      ? previous
      : undefined;
  }
  if (draft?.revision === revision && draft.text !== text) return undefined;
  const entry = Object.freeze({ entryId: request.entryId, revision, text });
  return Object.freeze({
    draft: draft && draft.revision > revision ? draft : null,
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
) => {
  const { threadId, kind } = request;
  if (
    !threadId.trim() ||
    (kind !== "read" && (!Number.isSafeInteger(request.revision) || request.revision < 1)) ||
    (kind === "stash" && !request.entryId.trim())
  )
    return "failed" as const;
  const owner = ownerFor(issuer, target, threadId);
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
  const next = update(snapshot, request);
  if (!next) return "failed" as const;
  if (next !== snapshot) {
    try {
      const status = store.commit(owner, snapshot, next);
      if (status !== "committed") return status;
    } catch {
      return "uncertain" as const;
    }
  }
  const { revision } = request;
  const receipt =
    kind === "stash"
      ? ({ kind, threadId, revision, entryId: request.entryId } as const)
      : ({ kind, threadId, revision } as const);
  return { owner, snapshot: next, result: Object.freeze(receipt) };
};
