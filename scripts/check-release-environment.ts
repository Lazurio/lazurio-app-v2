// Fails unless the Environment the build names (RELEASE_BUILD_ENVIRONMENT) is set up and, when the
// run publishes (RELEASE_PUBLISH), the release Environment of RELEASE_CHANNEL protects its
// publication (lib/release-environment.ts). Reads GitHub's API through HttpClient and Schema.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";

import { checkReleaseEnvironment } from "./lib/release-environment.ts";

const program = Effect.gen(function* () {
  const channel = yield* Config.Literals(["nightly", "stable"], "RELEASE_CHANNEL");
  const repository = yield* Config.String("GITHUB_REPOSITORY");
  const token = yield* Config.Redacted("GITHUB_TOKEN");
  const stableApprover = yield* Config.Int("RELEASE_STABLE_APPROVER_ID");
  const build = yield* Config.Literals(
    ["lazurio-app-signing", "lazurio-app-unsigned"],
    "RELEASE_BUILD_ENVIRONMENT",
  );
  const publish = yield* Config.Boolean("RELEASE_PUBLISH");
  yield* checkReleaseEnvironment({
    channel,
    repository,
    token,
    stableApprover,
    build,
    publish,
  });
});

NodeRuntime.runMain(
  program.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))),
);
