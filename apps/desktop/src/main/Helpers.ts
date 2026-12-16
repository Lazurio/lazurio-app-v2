import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { decodeFrames, encodeFrame } from "@lazurio/app-contracts/framing";
import {
  AppMessageSchema,
  HelperMessageSchema,
  type HelperMessage,
} from "@lazurio/app-contracts/helper/v1";
import * as HostProcess from "@lazurio/app-shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { HelperStatus } from "../shared/bridge.ts";
import { lineWriter } from "./LogFile.ts";

// Starts a helper process and holds the conversation of proto/lazurio/app/helper/v1 with it: the
// helper's Hello, a Ping answered by its Pong, requests that each wait for the reply with their id,
// the helper's own messages (request_id 0) as a stream of events that ends with its output, and
// Shutdown when the scope closes.

const PROTOCOL_VERSION = 1;

// What a request carries: the kind of an AppMessage, as `create` takes it.
type RequestKind = NonNullable<MessageInitShape<typeof AppMessageSchema>["kind"]>;
const REPLY_TIMEOUT = "10 seconds";
// A helper exits within this after Shutdown (docs/adr/0006, point 8).
const STOP_WITHIN = "2 seconds";

export interface HelperBinary {
  readonly name: string;
  readonly path: string;
  // Arguments for the program at path; end-to-end tests run a script through Node this way.
  readonly args?: ReadonlyArray<string>;
}

class HelperProtocolError extends Schema.TaggedError<HelperProtocolError>()("HelperProtocolError", {
  helper: Schema.String,
  problem: Schema.String,
}) {
  override get message(): string {
    return `${this.helper}: ${this.problem}`;
  }
}

export interface HelperConnection {
  readonly name: string;
  readonly version: string;
  // The process the app started, for end-to-end tests that end it by its PID.
  readonly pid: number;
  // Sends a request and waits for the helper's reply to it; fails at once once its output ended.
  readonly request: (kind: RequestKind) => Effect.Effect<HelperMessage, HelperProtocolError>;
  // The messages the helper sends on its own, after its Hello. They end with the helper's output.
  readonly events: Stream.Stream<HelperMessage>;
  // Waits until the helper's scope closed: true when, after Shutdown, the helper exited and its
  // output ended within two seconds, so every message it sent is among the events.
  readonly stopped: Effect.Effect<boolean>;
  // Whether the app began to stop the helper; an end of its output before that is unexpected.
  readonly stopping: Effect.Effect<boolean>;
  // Ends the helper's process by the PID the app started, never by its name: SIGTERM, which the
  // helper answers by ending what it started, and SIGKILL after two seconds (on Windows, Effect's
  // spawner runs `taskkill /T /F`). Waits until it exited; a process already gone is no failure.
  readonly end: Effect.Effect<void>;
  // Stops the helper now, as the scope's end would: Shutdown and the end of its input, then two
  // seconds to exit, then `end`. True only when the process exited.
  readonly shutdown: Effect.Effect<boolean>;
}

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

// Writes a helper's stderr to the main process's stderr as whole lines, each with the helper's name.
export const forwardOutput = (
  name: string,
  output: Stream.Stream<Uint8Array, unknown>,
  write: (line: string) => void = (line) => {
    process.stderr.write(line);
  },
): Effect.Effect<void> => {
  const lines = lineWriter((line) => write(`[${name}] ${line}`));
  const decoder = new TextDecoder();
  return output.pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => lines.push(decoder.decode(chunk, { stream: true }))),
    ),
    Effect.ignore,
    Effect.ensuring(
      Effect.sync(() => {
        lines.push(decoder.decode());
        lines.flush();
      }),
    ),
  );
};

type QuitStep = ((step: string) => void) & { readonly waitStep?: (step: string) => void };

// Only the first sign-out fixture observes the two branches. Keep the same timeout and
// delegate its sleep to the current clock. Neither branch's exit alone decides the stop.
const stopWait = <A, E>(work: Effect.Effect<A, E>, role: string, write: QuitStep["waitStep"]) => {
  const within = Effect.timeout(STOP_WITHIN);
  if (write === undefined || (role !== "lazurio-device" && role !== "lazurio-tailnet")) {
    return within(work);
  }
  const record = (step: string) => {
    try {
      write(`${role} stop ${step}`);
    } catch {
      // A missing file step must leave both exits intact.
    }
  };
  const observe = <B, F>(part: "work" | "sleep", task: Effect.Effect<B, F>) =>
    Effect.onExitPrimitive(task, (exit) => {
      const result = Exit.isSuccess(exit)
        ? "completed"
        : Cause.hasInterruptsOnly(exit.cause)
          ? "interrupted"
          : "failed";
      record(`${part} ${result}`);
      return undefined;
    });
  return Effect.clockWith((clock) =>
    Effect.provideService(within(observe("work", work)), Clock.Clock, {
      currentTimeMillis: clock.currentTimeMillis,
      currentTimeNanos: clock.currentTimeNanos,
      monotonicTimeNanos: clock.monotonicTimeNanos,
      currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
      currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      sleep: (duration) => {
        const sleep = clock.sleep(duration);
        // The clock returned its effect. This does not prove a timer was registered.
        record("sleep called");
        return observe("sleep", sleep);
      },
    }),
  );
};

const connect = Effect.fn("Helpers.connect")(function* (binary: HelperBinary, quitStep?: QuitStep) {
  // Only fixed roles and phases reach the E2E trace. The observer must not affect a stop.
  const role = binary.name;
  const mark = (
    phase:
      | "shutdown requested"
      | "stop wait started"
      | "writer ended"
      | "reader ended"
      | "exit code observed"
      | "stop wait completed"
      | "stop wait failed",
  ) => {
    if (role !== "lazurio-device" && role !== "lazurio-tailnet") return;
    try {
      quitStep?.(`${role} ${phase}`);
    } catch {
      // The diagnostic file or output may already be closed.
    }
  };
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const child = yield* spawner.spawn(
    ChildProcess.make(binary.path, [...(binary.args ?? [])], {
      stdin: "pipe",
      stderr: "pipe",
      // Scope cleanup uses the command options, independently of the explicit kill below.
      // Give a POSIX helper group the same grace after SIGTERM. Windows uses taskkill /T /F.
      ...(platform === "win32" ? {} : { forceKillAfter: STOP_WITHIN }),
    }),
  );
  // The helper's own lines go out through the main process's stderr, which the log file copies
  // (LogFile.teeProcessOutput): an app started from the Dock or the Start menu has no terminal.
  yield* forwardOutput(binary.name, child.stderr).pipe(Effect.forkScoped);
  const failure = (problem: string) => new HelperProtocolError({ helper: binary.name, problem });

  const outbox = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const writer = yield* Stream.fromQueue(outbox).pipe(Stream.run(child.stdin), Effect.forkScoped);
  const send = (requestId: bigint, kind: RequestKind) =>
    Queue.offer(
      outbox,
      encodeFrame(AppMessageSchema, create(AppMessageSchema, { requestId, kind })),
    );

  const replies = decodeFrames(HelperMessageSchema, Stream.toAsyncIterable(child.stdout));
  const first = yield* Effect.tryPromise({
    try: () => replies.next(),
    catch: () => failure("its output could not be read"),
  }).pipe(
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () => Effect.fail(failure("it did not say Hello in time")),
    }),
  );
  if (first.done === true) return yield* failure("it closed its output");
  const hello = first.value;
  if (hello.kind.case !== "hello") return yield* failure("its first message was not Hello");
  if (hello.kind.value.protocolVersion !== PROTOCOL_VERSION) {
    return yield* failure(`it speaks protocol ${hello.kind.value.protocolVersion}`);
  }
  if (hello.kind.value.helperName !== binary.name) {
    return yield* failure(`it introduced itself as ${hello.kind.value.helperName}`);
  }

  const events = yield* Queue.unbounded<HelperMessage, Cause.Done>();
  const pending = new Map<bigint, Deferred.Deferred<HelperMessage, HelperProtocolError>>();
  // Once the output ended, no reply can come: every waiting request fails at once, and so does
  // every later one.
  let outputEnded = false;
  const endOutput = Effect.suspend(() => {
    outputEnded = true;
    const waiting = [...pending.values()];
    pending.clear();
    return Effect.forEach(waiting, (reply) =>
      Deferred.fail(reply, failure("its output ended")),
    ).pipe(Effect.andThen(Queue.end(events)));
  });
  const reader = yield* Stream.fromAsyncIterable(replies, () =>
    failure("its output could not be read"),
  ).pipe(
    Stream.runForEach((message) => {
      if (message.requestId === 0n) return Queue.offer(events, message);
      const waiting = pending.get(message.requestId);
      pending.delete(message.requestId);
      return waiting === undefined ? Effect.void : Deferred.succeed(waiting, message);
    }),
    Effect.ignore,
    Effect.ensuring(endOutput),
    Effect.forkScoped,
  );

  // Observing a fiber ending includes failure or interruption. It does not confirm delivery or EOF.
  if (quitStep !== undefined) {
    writer.addObserver(() => mark("writer ended"));
    reader.addObserver(() => mark("reader ended"));
  }

  let nextRequestId = 1n;
  const request = Effect.fn("Helpers.request")(function* (kind: RequestKind) {
    const requestId = nextRequestId;
    nextRequestId += 1n;
    const reply = yield* Deferred.make<HelperMessage, HelperProtocolError>();
    pending.set(requestId, reply);
    if (outputEnded) {
      pending.delete(requestId);
      return yield* failure("its output ended");
    }
    yield* send(requestId, kind);
    return yield* Deferred.await(reply).pipe(
      Effect.timeoutOrElse({
        duration: REPLY_TIMEOUT,
        orElse: () => Effect.fail(failure(`it did not answer request ${requestId} in time`)),
      }),
    );
  });

  // Shutdown, the end of the helper's input, and then its exit and the end of its output, which
  // the reader takes in before the scope ends it.
  // The first stop does the work, from the scope's end or from `shutdown`; a later one waits for it.
  const stopped = yield* Deferred.make<boolean>();
  const stopping = yield* Deferred.make<void>();
  const stop = Effect.gen(function* () {
    if (!(yield* Deferred.succeed(stopping, undefined))) return yield* Deferred.await(stopped);
    if (quitStep !== undefined) mark("shutdown requested");
    // Only a successful exitCode read is evidence of exit. A timed-out wait or a signal is not.
    const exitCode =
      quitStep === undefined
        ? child.exitCode
        : child.exitCode.pipe(Effect.tap(() => Effect.sync(() => mark("exit code observed"))));
    const wait = stopWait(Effect.all([exitCode, Fiber.await(reader)]), role, quitStep?.waitStep);
    const inTime = yield* send(nextRequestId, { case: "shutdown", value: {} }).pipe(
      Effect.andThen(Queue.end(outbox)),
      // Ending the queue does not mean the writer or the helper received Shutdown.
      Effect.andThen(
        quitStep === undefined
          ? wait
          : Effect.suspend(() => {
              mark("stop wait started");
              return wait;
            }),
      ),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    yield* Deferred.succeed(stopped, inTime);
    if (quitStep !== undefined) mark(inTime ? "stop wait completed" : "stop wait failed");
    return inTime;
  }).pipe(Effect.uninterruptible);
  const kill = child
    .kill({ killSignal: "SIGTERM", forceKillAfter: STOP_WITHIN })
    .pipe(Effect.ignore);
  yield* Effect.addFinalizer(() => stop);

  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const pong = yield* request({ case: "ping", value: { nonce } });
  if (pong.kind.case !== "pong" || !sameBytes(pong.kind.value.nonce, nonce)) {
    return yield* failure("it did not answer Ping with its Pong");
  }

  const connection: HelperConnection = {
    name: binary.name,
    version: hello.kind.value.helperVersion,
    request,
    events: Stream.fromQueue(events),
    stopped: Deferred.await(stopped),
    stopping: Deferred.isDone(stopping),
    pid: child.pid,
    end: kill,
    shutdown: stop.pipe(
      Effect.flatMap((inTime) =>
        inTime
          ? Effect.succeed(true)
          : kill.pipe(
              Effect.andThen(child.isRunning),
              Effect.map((running) => !running),
              Effect.orElseSucceed(() => false),
            ),
      ),
      Effect.uninterruptible,
    ),
  };
  return connection;
});

export interface StartedHelper {
  readonly status: HelperStatus;
  readonly connection: Option.Option<HelperConnection>;
}

// Starts each helper for as long as the scope lives and reports how each one came up. A helper
// that fails does not stop the app; its status says why.
export const startAll = (binaries: ReadonlyArray<HelperBinary>, quitStep?: QuitStep) =>
  Effect.forEach(
    binaries,
    (binary) =>
      connect(binary, quitStep).pipe(
        Effect.map((connection): StartedHelper => ({
          status: { name: binary.name, state: "ready", version: connection.version },
          connection: Option.some(connection),
        })),
        Effect.catch((error) =>
          Effect.succeed<StartedHelper>({
            status: { name: binary.name, state: "failed", problem: error.message },
            connection: Option.none(),
          }),
        ),
      ),
    { concurrency: "unbounded" },
  );
