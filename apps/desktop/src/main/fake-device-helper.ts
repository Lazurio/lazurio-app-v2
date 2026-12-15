// Tests only: lazurio-device. After Shutdown "stop" exits, "linger" never exits, "crash" exits after
// Ping, "mute" closes its output. "v3": StartChannel gets Connecting, then the next of
// LAZURIO_FAKE_DEVICE_OUTCOMES (connected, working, needs-hand-over, refused:<reason>); FAKE_DEVICE_STOP
// =silent ignores StopChannel; FAKE_DEVICE_AGENT_FILE's "<id>|<label>" holds the computer while it
// exists (StopAgent removes it); FAKE_DEVICE_STOP_AGENT=fail refuses StopAgent.
// LAZURIO_FAKE_DEVICE_EXIT_AFTER_READY=true exits after DeviceReady without DeviceStopped.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A fixture outside Effect: a file that appears.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A fixture outside Effect: the file's folder.
import * as NodePath from "node:path";

import { create, type MessageInitShape } from "@bufbuild/protobuf";
import type { ChannelStateSchema } from "@lazurio/app-contracts/device/v1";
import { decodeFrames, encodeFrame } from "@lazurio/app-contracts/framing";
import {
  AppMessageSchema,
  HelperMessageSchema,
  type AppMessage,
} from "@lazurio/app-contracts/helper/v1";

const afterShutdown = process.argv[2] ?? "stop";
// Only the scope-close test uses this peer. Record receipt separately from the parent's writes.
const trace = afterShutdown === "resist" ? process.argv[3] : undefined;
if (trace !== undefined) {
  process.on("SIGTERM", () => NodeFS.appendFileSync(trace, "term\n"));
  // A broken parent must not strand this process. Reaching the guard fails the trace assertion.
  // @effect-diagnostics-next-line globalTimers:off - Independent fixture cleanup, never a success path.
  setTimeout(() => {
    NodeFS.appendFileSync(trace, "guard\n");
    process.exit(1);
  }, 10_000);
}
const servesV3 = afterShutdown === "v3";
const outcomes = (process.env["LAZURIO_FAKE_DEVICE_OUTCOMES"] ?? "")
  .split(",")
  .filter((outcome) => outcome !== "");
const silentStop = process.env["LAZURIO_FAKE_DEVICE_STOP"] === "silent";
const failStopAgent = process.env["LAZURIO_FAKE_DEVICE_STOP_AGENT"] === "fail";

type Kind = NonNullable<MessageInitShape<typeof HelperMessageSchema>["kind"]>;
type AppKind = AppMessage["kind"];
type ChannelStateInit = NonNullable<MessageInitShape<typeof ChannelStateSchema>["state"]>;

const send = (message: MessageInitShape<typeof HelperMessageSchema>) => {
  process.stdout.write(encodeFrame(HelperMessageSchema, create(HelperMessageSchema, message)));
};
const answer = (requestId: bigint, kind: Kind) => send({ requestId, kind });

const stopped = () => {
  send({ requestId: 0n, kind: { case: "deviceStopped", value: { allEnginesEnded: true } } });
  if (afterShutdown === "linger") {
    // Keeps the process alive until the test's scope ends it by its PID.
    // @effect-diagnostics-next-line globalTimers:off - A fixture outside Effect, as small as it can be.
    setInterval(() => {}, 1000);
    return;
  }
  process.exit(0);
};

// The state a StartChannel's channel reaches after Connecting.
const outcomeOf = (outcome: string): ChannelStateInit => {
  if (outcome === "needs-hand-over") {
    return {
      case: "needsHandOver",
      value: { reason: "session_ended", failedAttempts: 0, retryAfterMs: 0n, httpStatus: 0 },
    };
  }
  if (outcome === "working") {
    return { case: "working", value: { tool: "click", application: "E2E" } };
  }
  if (outcome.startsWith("refused:")) {
    return { case: "refused", value: { reason: outcome.slice("refused:".length), httpStatus: 0 } };
  }
  return { case: "connected", value: {} };
};

let idle = 1n;

// An agent takes the computer once the test writes the file, as the helper says on its own, and
// its hold ends on its own once the test removes it. With LAZURIO_FAKE_DEVICE_AGENT_STEPS=<n> the
// holder's channel then runs n quick steps, each working and then connected again.
const agentFile = process.env["LAZURIO_FAKE_DEVICE_AGENT_FILE"];
const agentSteps = Number(process.env["LAZURIO_FAKE_DEVICE_AGENT_STEPS"] ?? "0");
let held = false;
const lockState = (holderEnvironmentId: string, holderEnvironmentLabel: string) => {
  idle += 1n;
  send({
    requestId: 0n,
    kind: {
      case: "lockState",
      value: {
        idle: holderEnvironmentId === "",
        sequence: idle,
        holderEnvironmentId,
        holderEnvironmentLabel,
      },
    },
  });
};
const followAgentFile = () => {
  if (agentFile === undefined) return;
  const look = () => {
    const there = NodeFS.existsSync(agentFile);
    if (held && !there) {
      held = false;
      lockState("", "");
      return;
    }
    if (held || !there) return;
    held = true;
    const [environmentId = "", label = ""] = NodeFS.readFileSync(agentFile, "utf8").split("|");
    lockState(environmentId, label);
    for (let step = 0; step < agentSteps; step += 1) {
      for (const state of [outcomeOf("working"), outcomeOf("connected")]) {
        send({ requestId: 0n, kind: { case: "channelState", value: { environmentId, state } } });
      }
    }
  };
  // A runner out of inotify watches cannot watch the folder; the fixture then looks every 50 ms.
  try {
    const watcher = NodeFS.watch(NodePath.dirname(agentFile), look);
    watcher.on("error", () => {
      watcher.close();
      lookEvery50Ms();
    });
  } catch {
    lookEvery50Ms();
  }
  function lookEvery50Ms() {
    // @effect-diagnostics-next-line globalTimers:off - A fixture outside Effect, as small as it can be.
    setInterval(look, 50);
  }
  look();
};
const v3 = (requestId: bigint, request: AppKind): boolean => {
  if (!servesV3) return false;
  switch (request.case) {
    case "configureDevice":
      answer(requestId, { case: "deviceReady", value: { contractVersion: 3 } });
      if (process.env["LAZURIO_FAKE_DEVICE_EXIT_AFTER_READY"] === "true") process.exit(1);
      followAgentFile();
      return true;
    case "startChannel": {
      const { environmentId } = request.value;
      answer(requestId, {
        case: "channelState",
        value: { environmentId, state: { case: "connecting", value: { failedAttempts: 0 } } },
      });
      const state = outcomeOf(outcomes.shift() ?? "connected");
      send({ requestId: 0n, kind: { case: "channelState", value: { environmentId, state } } });
      return true;
    }
    case "stopChannel": {
      if (silentStop) return true;
      const { environmentId } = request.value;
      answer(requestId, {
        case: "channelState",
        value: { environmentId, state: { case: "off", value: {} } },
      });
      return true;
    }
    case "stopAgent":
      process.stderr.write("lazurio-fake-device stop-agent\n");
      if (failStopAgent) {
        answer(requestId, {
          case: "failure",
          value: { code: "stop_failed", message: "the test refuses the stop" },
        });
        return true;
      }
      idle += 1n;
      held = false;
      answer(requestId, {
        case: "lockState",
        value: { idle: true, sequence: idle, holderEnvironmentId: "", holderEnvironmentLabel: "" },
      });
      // Stopped, the agent takes the computer again once the test writes the file anew.
      if (agentFile !== undefined) NodeFS.rmSync(agentFile, { force: true });
      return true;
    default:
      return false;
  }
};

send({
  requestId: 0n,
  kind: {
    case: "hello",
    value: { protocolVersion: 1, helperName: "lazurio-device", helperVersion: "0.0.0-test" },
  },
});

for await (const message of decodeFrames(AppMessageSchema, process.stdin)) {
  if (message.kind.case === "ping") {
    send({
      requestId: message.requestId,
      kind: { case: "pong", value: { nonce: message.kind.value.nonce } },
    });
    if (afterShutdown === "mute") {
      process.stdout.end();
      // @effect-diagnostics-next-line globalTimers:off - A fixture outside Effect, as small as it can be.
      setInterval(() => {}, 1000);
    }
  } else if (message.kind.case === "shutdown") {
    if (trace !== undefined) {
      NodeFS.appendFileSync(trace, "shutdown\n");
      continue;
    }
    stopped();
    break;
  } else if (v3(message.requestId, message.kind)) {
    continue;
  } else if (afterShutdown === "crash") {
    process.exit(1);
  }
}
if (trace !== undefined) NodeFS.appendFileSync(trace, "eof\n");
