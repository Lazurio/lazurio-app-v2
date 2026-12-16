import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ChatAccountSnapshot } from "./AuthClient.ts";
import { personalChatCandidate, type CandidateInput } from "./PersonalChatCandidate.ts";
import { personalChatReads } from "./PersonalChatReads.ts";

// Only the host creates these references. A binding lives through changes of selection,
// but never across withdrawal or a new sign-in, even at the same origin and ID.
type Reply = Parameters<typeof personalChatReads>[0];
type Binding = {
  readonly session: symbol;
  readonly issuer: string;
  readonly subject: string;
  readonly authSessionId: string;
  readonly target: CandidateInput["target"];
  readonly tailnet: string;
  readonly controlUrl: string;
};
type Host = {
  readonly currentAccount: Effect.Effect<ChatAccountSnapshot>;
  // Test the exact uninterrupted lifetime, independently of the current selection.
  readonly live: (binding: Binding) => boolean;
  readonly retire: (binding: Binding) => void; // invalidate synchronously before teardown
};
type Selection = { readonly binding: Binding; readonly started: Reply["started"] };
type Dispatch = { readonly side: "catalog" | "networks"; readonly selection: Selection };
type Entry = Host & {
  readonly selected: () => Selection | undefined;
  // Start a new direct read when run. Keep this dispatch locally with the response.
  // Recheck the selection before sending if the reader itself has to wait.
  readonly issue: (dispatch: Dispatch) => Effect.Effect<{ dispatch: Dispatch; reply: Reply }>;
  readonly running: () => CandidateInput["running"];
  readonly checkOwner: (selection: Selection) => void; // synchronous handoff only
};

// Keep just the current choice. Every change, including a return to the same
// binding, invalidates the previous attempt synchronously.
export const makePersonalSelection = () => {
  let current: Selection | undefined;
  return {
    selected: () => current,
    select: (binding: Binding) => {
      current = Object.freeze({
        binding,
        started: Object.freeze({ session: binding.session, attempt: Symbol() }),
      });
      return current;
    },
    clear: () => {
      current = undefined;
    },
  };
};

const sameAccount = (a: ChatAccountSnapshot, b: Binding) =>
  b.issuer.trim() !== "" &&
  b.subject.trim() !== "" &&
  b.authSessionId.trim() !== "" &&
  a.status === "verified" &&
  Option.contains(a.sessionId, b.authSessionId) &&
  Option.isSome(a.account) &&
  a.account.value.issuer === b.issuer &&
  a.account.value.subject === b.subject;
const pending = (started: Reply["started"]): Reply => ({
  started,
  requested: true,
  redirected: false,
  status: "pending",
  body: undefined,
});

const belongs = ({ binding, started }: Selection, reply: Reply) =>
  binding.session === started.session &&
  reply.started.session === started.session &&
  reply.started.attempt === started.attempt;

// A complete read can withdraw a running target without a catalog. Presence
// alone never establishes eligibility or extends access. The caller must pass
// the observation captured at dispatch, even if a different row is selected.
export const observePersonalRoute = (host: Host, observation: Selection, reply: Reply) =>
  Effect.map(host.currentAccount, (account) => {
    const { binding } = observation;
    if (!belongs(observation, reply) || !host.live(binding) || !sameAccount(account, binding))
      return "stale";
    const { networks } = personalChatReads(pending(reply.started), reply);
    if (networks.status !== "negotiated") return "unknown";
    const present = networks.value.some(
      (n) =>
        n.source === "organization" &&
        n.tailnet === binding.tailnet &&
        n.controlUrl === binding.controlUrl &&
        n.memberships.length > 0 &&
        n.domains?.some(
          (d) =>
            d.source === "personal-owner" &&
            d.id === binding.target.id &&
            d.origin === binding.target.origin,
        ),
    );
    if (present) return "still-listed";
    host.retire(binding);
    return "withdrawn";
  });

// Only hand off for a fresh owner check. This says nothing about changes after
// the last observation. Invalidate the choice on every switch and recheck after
// any further wait, including the owner check itself.
export const beforePersonalEntry = Effect.fn("beforePersonalEntry")(function* (
  host: Entry,
  selection: Selection,
) {
  const { binding, started } = selection;
  const selected = (a: ChatAccountSnapshot) =>
    sameAccount(a, binding) &&
    binding.session === started.session &&
    host.live(binding) &&
    host.selected() === selection;
  const current = Effect.map(host.currentAccount, selected);
  const issue = Effect.fn("personal.read")(function* (side: Dispatch["side"]) {
    if (!(yield* current)) return;
    const dispatch = { side, selection };
    const result = yield* host.issue(dispatch);
    const { reply } = result;
    if (result.dispatch !== dispatch || !belongs(selection, reply)) return;
    // A changed selection cancels entry. A completed network read still belongs
    // to the original live binding, whose withdrawal cannot wait for the next catalog.
    if (side === "catalog" && !(yield* current)) return;
    return reply;
  });

  const catalog = yield* issue("catalog");
  if (!catalog) return "stale";
  const { directory } = personalChatReads(catalog, pending(started));
  if (directory.status !== "negotiated") return "catalog-unavailable";
  if (
    !directory.value.personal.some(
      (row) =>
        row.record === "valid" &&
        row.source === "personal-owner" &&
        row.id === binding.target.id &&
        row.origin === binding.target.origin &&
        row.tailnet === binding.tailnet,
    )
  )
    return "not-listed";

  // Never reuse a prefetch, even if it completes after the catalog.
  const networks = yield* issue("networks");
  if (!networks) return "stale";
  const observation = yield* observePersonalRoute(host, selection, networks);
  if (observation === "withdrawn" || observation === "stale") return observation;
  // No await between the final account/selection check, live route snapshot and handoff.
  return yield* Effect.map(host.currentAccount, (account) => {
    if (!selected(account)) return "stale";
    if (observation !== "still-listed") return "networks-unavailable";
    const candidate = personalChatCandidate({
      current: started,
      target: binding.target,
      ...personalChatReads(catalog, networks),
      running: host.running(),
    });
    if (candidate !== "candidate-for-owner-verification") return candidate;
    host.checkOwner(selection);
    return "owner-check-only";
  });
});
