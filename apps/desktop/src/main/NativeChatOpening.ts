import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Electron from "electron";
import type { ChatAccountSnapshot } from "./AuthClient.ts";
import { hardenSession, registerIsolatedLocalView } from "./Hardening.ts";
import {
  applyChatText,
  makeChatTextState,
  type ChatTextRequest,
  type ChatTextStore,
  type ChatTextResult,
} from "./NativeChatText.ts";
import { LOCAL_ENTRY } from "./LocalScheme.ts";
import {
  runBoundChatOperation,
  type NativeChatSnapshot,
  type NativeChatTarget,
} from "./NativeChatTransport.ts";
import { authorizeChatSender, type ChatIpcEvent } from "./NativeChatView.ts";

interface Options {
  readonly hostVersion: string;
  readonly clientVersion: string;
  readonly currentAccount: Effect.Effect<ChatAccountSnapshot>;
  // One complete live selection per owner. Omitted on document-only openings.
  readonly readBindings?: NativeChatSnapshot;
  readonly textStore?: ChatTextStore;
  readonly electron: Pick<typeof Electron, "session" | "WebContentsView">;
  // Register the local bundle protocol only. This opening owns the request guard.
  readonly prepare: (session: Electron.Session) => Effect.Effect<void, Error, Scope.Scope>;
}

// Private compatibility gate for the unconnected host. Neither the shipped bridge
// nor two equally unknown versions qualify. Pin verification belongs at composition.
const prepared = "lazurio.remote-desktop-bridge.v3";
let sequence = 0n;
const issued = new WeakSet<Electron.Session>();

const ownerOf = (snapshot: ChatAccountSnapshot) => {
  if (
    snapshot.status !== "verified" ||
    Option.isNone(snapshot.account) ||
    Option.isNone(snapshot.sessionId)
  )
    return undefined;
  const { issuer, subject } = snapshot.account.value;
  const sessionId = snapshot.sessionId.value;
  if (!issuer.trim() || !subject.trim() || !sessionId.trim()) return undefined;
  return { issuer, subject, sessionId };
};

// Closing on navigation retires the sender, but Electron may already be loading
// the next document. Protect the entry handler as well, even on same-URL reload.
const restrictDocument = (session: Electron.Session, id: number) => {
  let first = true;
  session.webRequest.onBeforeRequest((details, done) => {
    if (details.resourceType !== "mainFrame") {
      done({});
      return;
    }
    const allow = first && details.webContentsId === id && details.url === LOCAL_ENTRY;
    first = false;
    done({ cancel: !allow });
  });
  return () => {
    first = false;
  };
};

// One owner per sign-in. Dispose synchronously when sign-out starts, even if Auth
// still reports the old snapshot. A new open supersedes every pending or live view.
export const makeChatOpening = (options: Options) => {
  let disposed = false;
  let retire: (() => void) | undefined;
  const dispose = () => {
    disposed = true;
    retire?.();
  };
  const compatible = () =>
    !disposed && options.hostVersion === prepared && options.clientVersion === prepared;

  const open = Effect.gen(function* () {
    retire?.();
    if (!compatible()) return Option.none();
    let revokeEntry: (() => void) | undefined;
    let contents: Electron.WebContents | undefined;
    const close = () => {
      if (retire !== close) return;
      retire = undefined;
      revokeEntry?.();
      revokeEntry = undefined;
      const previous = contents;
      contents = undefined;
      if (previous && !previous.isDestroyed()) previous.close();
    };
    retire = close;
    const current = () => retire === close && compatible();
    yield* Effect.addFinalizer(() => Effect.sync(close));

    const start = Effect.gen(function* () {
      const owner = ownerOf(yield* options.currentAccount);
      if (!owner || !current()) return Option.none();
      const sameOwner = (snapshot: ChatAccountSnapshot) => {
        const live = ownerOf(snapshot);
        if (
          !current() ||
          live?.issuer !== owner.issuer ||
          live.subject !== owner.subject ||
          live.sessionId !== owner.sessionId
        ) {
          close();
          return false;
        }
        return true;
      };
      const verified = Effect.map(options.currentAccount, sameOwner);

      // Electron retains named memory partitions after their last view closes.
      const session = options.electron.session.fromPartition(
        "lazurio-chat-opening-" + String(++sequence),
      );
      if (session.isPersistent() || session.getStoragePath() !== null || issued.has(session))
        return Option.none();
      issued.add(session);
      yield* hardenSession(session);
      if (!(yield* Effect.isSuccess(options.prepare(session))) || !(yield* verified))
        return Option.none();
      const view = new options.electron.WebContentsView({
        webPreferences: {
          session,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
          webviewTag: false,
          navigateOnDragDrop: false,
          spellcheck: false,
        },
      });
      const sender = view.webContents;
      contents = sender;
      if (!current() || sender.isDestroyed() || sender.session !== session) return Option.none();
      revokeEntry = restrictDocument(session, sender.id);
      registerIsolatedLocalView(sender);
      sender.once("destroyed", close);
      sender.once("render-process-gone", close);
      let initial = true;
      sender.on("did-start-navigation", (event) => {
        if (!event.isMainFrame || event.isSameDocument) return;
        if (!initial || event.url !== LOCAL_ENTRY) close();
        initial = false;
      });
      const loaded = yield* Effect.isSuccess(
        Effect.tryPromise({
          try: () => sender.loadURL(LOCAL_ENTRY),
          catch: () => "load-failed" as const,
        }),
      );
      if (!loaded || initial || !current() || !(yield* verified) || sender.isDestroyed())
        return Option.none();
      const frame = sender.mainFrame;
      const registered = new Map([[sender.id, session]]);
      const matches = (event: ChatIpcEvent) => {
        try {
          return (
            current() &&
            event.sender === sender &&
            !sender.isDestroyed() &&
            !frame.detached &&
            !frame.isDestroyed() &&
            event.senderFrame === frame &&
            authorizeChatSender(registered, event, session).authorized
          );
        } catch {
          // Electron can detach the original frame while a request is pending.
          return false;
        }
      };
      if (!matches({ sender, senderFrame: frame })) return Option.none();

      // A point-in-time sender check only. No target, transport or recovery rights.
      const authorizeSender = Effect.fn("NativeChatOpening.authorizeSender")(function* (
        event: ChatIpcEvent,
      ) {
        return matches(event) && (yield* verified) && matches(event);
      });
      const runOperation = <A, R>(
        event: ChatIpcEvent,
        target: NativeChatTarget,
        prepare: Effect.Effect<A, never, R>,
        apply: (result: A) => undefined,
      ) => {
        if (!matches(event) || !options.readBindings) return Effect.succeed("skipped" as const);
        return runBoundChatOperation(
          options.currentAccount,
          options.readBindings,
          target,
          (account) => matches(event) && sameOwner(account),
          prepare,
          apply,
        );
      };
      const textState = makeChatTextState();
      // Capture the document, pair and flat text values at invocation, even
      // when the caller schedules this one-shot effect later.
      const runText = (
        event: ChatIpcEvent,
        target: NativeChatTarget,
        input: ChatTextRequest,
        deliver: (result: ChatTextResult) => undefined,
      ): Effect.Effect<"skipped" | "uncertain" | "failed" | "delivered"> => {
        const store = options.textStore;
        if (!store || !matches(event)) return Effect.succeed("skipped" as const);
        const source = { sender: event.sender, senderFrame: event.senderFrame };
        const original = { receipt: target.receipt, binding: target.binding };
        const request = Object.freeze({ ...input });
        let outcome: ReturnType<typeof applyChatText> | undefined;
        const access = runOperation(source, original, Effect.void, () => {
          outcome = applyChatText(store, owner.issuer, original, request, textState);
        });
        return Effect.gen(function* () {
          if ((yield* access) !== "applied" || !outcome) return "skipped" as const;
          const pending = outcome;
          outcome = undefined;
          if (typeof pending === "string") return pending;
          // A commit can outlive its reply. Check both the original opening
          // and the exact snapshot again at the point of synchronous delivery.
          let result: "delivered" | "skipped" | "uncertain" | "failed" =
            request.kind === "read" ? "skipped" : "uncertain";
          yield* runOperation(source, original, Effect.void, () => {
            try {
              const part = request.kind === "draft" ? "draft" : "thread";
              if (!store.current(pending.owner, pending.snapshot, part)) return;
              deliver(pending.result);
              result = "delivered";
            } catch {
              result = request.kind === "read" ? "failed" : "uncertain";
            }
          });
          return result;
        });
      };
      return Option.some({ view, authorizeSender, runOperation, runText });
    });
    return yield* start.pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (exit._tag === "Failure" || Option.isNone(exit.value)) close();
        }),
      ),
    );
  });
  return { open, dispose };
};
