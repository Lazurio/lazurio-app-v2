// Release Environment guard (docs/adr/0005, point 3; docs/signing.md), failing closed:
// unknown Environments, extra reviewers, admin bypass, and wildcard "*" policies are refused.
// Stable requires the exact set of human reviewers; signing, nightly, and stable require their exact refs.
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

export interface DeploymentRefRule {
  readonly type: string;
  readonly name: string;
}

export interface DeploymentPolicyFacts {
  readonly customBranchPolicies: boolean;
  readonly protectedBranches: boolean;
  readonly rules: ReadonlyArray<DeploymentRefRule>;
  // True when GitHub reports more rules (total_count) than the page returned; fails closed.
  readonly truncated?: boolean;
}

interface EnvironmentReviewer {
  readonly type: string;
  readonly id: number;
}

export interface EnvironmentFacts {
  readonly exists: boolean;
  readonly reviewers: ReadonlyArray<EnvironmentReviewer>;
  readonly preventSelfReview?: boolean | undefined;
  // Undefined when GitHub's deployment_branch_policy is null (any ref may deploy).
  readonly deploymentPolicy: DeploymentPolicyFacts | undefined;
  // Undefined when GitHub does not say, which counts as a bypass.
  readonly adminsCanBypass: boolean | undefined;
}

export type BuildEnvironment = "lazurio-app-signing" | "lazurio-app-unsigned";
type ProtectedEnvironment = "lazurio-app-signing" | "lazurio-app-nightly" | "lazurio-app-stable";

// Exact deployment branch/tag policies required for each protected Environment
// (docs/signing.md and docs/adr/0005, point 3).
const REQUIRED_DEPLOYMENT_REFS: Readonly<
  Record<ProtectedEnvironment, ReadonlyArray<DeploymentRefRule>>
> = {
  "lazurio-app-signing": [
    { type: "branch", name: "main" },
    { type: "tag", name: "v*" },
  ],
  "lazurio-app-nightly": [{ type: "branch", name: "main" }],
  "lazurio-app-stable": [{ type: "tag", name: "v*" }],
};

const ruleKey = (rule: DeploymentRefRule): string => `${rule.type}:${rule.name}`;

const formatRules = (rules: ReadonlyArray<DeploymentRefRule>): string =>
  rules.length === 0 ? "(none)" : rules.map((rule) => `${rule.type} "${rule.name}"`).join(", ");

const deploymentPolicyProblem = (
  name: ProtectedEnvironment,
  policy: DeploymentPolicyFacts | undefined,
): string | undefined => {
  const expected = REQUIRED_DEPLOYMENT_REFS[name];
  if (policy === undefined) {
    return `the Environment ${name} allows deployments from any ref`;
  }
  if (!policy.customBranchPolicies || policy.protectedBranches) {
    return `the Environment ${name} must use custom deployment branch/tag policies (${formatRules(expected)})`;
  }
  if (policy.truncated === true) {
    return `the Environment ${name} has more deployment branch/tag policies than could be verified; expected exactly ${formatRules(expected)}`;
  }
  const actualKeys = new Set(policy.rules.map(ruleKey));
  const exactMatch =
    policy.rules.length === expected.length &&
    actualKeys.size === expected.length &&
    expected.every((rule) => actualKeys.has(ruleKey(rule)));
  if (!exactMatch) {
    return `the Environment ${name} must allow deployments only from ${formatRules(expected)}, got ${formatRules(policy.rules)}`;
  }
  return undefined;
};

// Keep the policy in reviewed source so workflow inputs cannot redefine who may approve.
const STABLE_REVIEWERS = [16311043, 75844933, 270175568] as const;

export const environmentProblem = (
  channel: "nightly" | "stable",
  facts: EnvironmentFacts,
): string | undefined => {
  const name = `lazurio-app-${channel}` as const;
  if (!facts.exists) return `the Environment ${name} does not exist`;
  const policyProblem = deploymentPolicyProblem(name, facts.deploymentPolicy);
  if (policyProblem !== undefined) return policyProblem;
  if (channel === "stable") {
    if (
      facts.reviewers.length !== STABLE_REVIEWERS.length ||
      !STABLE_REVIEWERS.every((id) =>
        facts.reviewers.some((reviewer) => reviewer.type === "User" && reviewer.id === id),
      )
    ) {
      return `the Environment ${name} must have exactly the three designated human reviewers`;
    }
    if (facts.preventSelfReview !== true) {
      return `the Environment ${name} must prevent self-review`;
    }
    if (facts.adminsCanBypass !== false) {
      return `the Environment ${name} must not let administrators bypass its protection rules`;
    }
  }
  return undefined;
};

// The Environment the build job names (docs/signing.md). GitHub would create a missing one without
// rules, so a build names lazurio-app-signing only once it exists with exact custom deployment
// policies for branch main and tag v* (#29, #31). lazurio-app-unsigned holds nothing and only has
// to exist (#29).
export const buildEnvironmentProblem = (
  name: BuildEnvironment,
  facts: Pick<EnvironmentFacts, "exists" | "deploymentPolicy">,
): string | undefined => {
  if (!facts.exists) return `the Environment ${name} does not exist`;
  if (name === "lazurio-app-signing") {
    return deploymentPolicyProblem(name, facts.deploymentPolicy);
  }
  return undefined;
};

const DeploymentBranchPolicySummary = Schema.Struct({
  protected_branches: Schema.Boolean,
  custom_branch_policies: Schema.Boolean,
});

const ListedEnvironment = Schema.Struct({
  name: Schema.String,
  protection_rules: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      prevent_self_review: Schema.optional(Schema.Boolean),
      reviewers: Schema.optional(
        Schema.Array(
          Schema.Struct({
            type: Schema.String,
            reviewer: Schema.Struct({ id: Schema.Number }),
          }),
        ),
      ),
    }),
  ),
  deployment_branch_policy: Schema.NullOr(DeploymentBranchPolicySummary),
  can_admins_bypass: Schema.optional(Schema.Boolean),
});

const Environments = Schema.Struct({
  environments: Schema.Array(ListedEnvironment),
});

const DeploymentBranchPolicies = Schema.Struct({
  total_count: Schema.Number,
  branch_policies: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      type: Schema.String,
    }),
  ),
});

const decodeEnvironments = Schema.decodeUnknownEffect(Environments);
const decodeDeploymentBranchPolicies = Schema.decodeUnknownEffect(DeploymentBranchPolicies);

export class UnprotectedEnvironment extends Schema.TaggedError<UnprotectedEnvironment>()(
  "UnprotectedEnvironment",
  { problem: Schema.String },
) {
  override get message(): string {
    return `${this.problem}; nothing is built or published until it is set up (docs/adr/0005, point 3; docs/signing.md)`;
  }
}

export const checkReleaseEnvironment = Effect.fn("ReleaseEnvironment.check")(function* (options: {
  readonly channel: "nightly" | "stable";
  readonly repository: string;
  readonly token: Redacted.Redacted<string>;
  readonly build: BuildEnvironment;
  readonly publish: boolean;
}) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const githubGet = (url: string) =>
    client.execute(
      HttpClientRequest.get(url).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bearerToken(Redacted.value(options.token)),
        HttpClientRequest.setHeader("x-github-api-version", "2022-11-28"),
      ),
    );

  const listed = yield* githubGet(
    `https://api.github.com/repos/${options.repository}/environments?per_page=100`,
  ).pipe(
    Effect.flatMap((response) => response.json),
    Effect.flatMap(decodeEnvironments),
  );
  const find = (name: string) => listed.environments.find((item) => item.name === name);

  const loadDeploymentPolicy = Effect.fn("ReleaseEnvironment.loadDeploymentPolicy")(function* (
    environment: typeof ListedEnvironment.Type | undefined,
  ) {
    if (environment === undefined || environment.deployment_branch_policy === null) {
      return undefined;
    }
    const summary = environment.deployment_branch_policy;
    if (!summary.custom_branch_policies || summary.protected_branches) {
      return {
        customBranchPolicies: summary.custom_branch_policies,
        protectedBranches: summary.protected_branches,
        rules: [],
      } satisfies DeploymentPolicyFacts;
    }
    const policies = yield* githubGet(
      `https://api.github.com/repos/${options.repository}/environments/${encodeURIComponent(environment.name)}/deployment-branch-policies?per_page=100`,
    ).pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(decodeDeploymentBranchPolicies),
    );
    return {
      customBranchPolicies: true,
      protectedBranches: false,
      rules: policies.branch_policies,
      truncated: policies.total_count !== policies.branch_policies.length,
    } satisfies DeploymentPolicyFacts;
  });

  const buildEnvironment = find(options.build);
  const buildPolicy =
    options.build === "lazurio-app-signing"
      ? yield* loadDeploymentPolicy(buildEnvironment)
      : undefined;
  const buildProblem = buildEnvironmentProblem(options.build, {
    exists: buildEnvironment !== undefined,
    deploymentPolicy: buildPolicy,
  });
  if (buildProblem !== undefined) {
    return yield* new UnprotectedEnvironment({ problem: buildProblem });
  }
  yield* Effect.logInfo(`the build may name the Environment ${options.build}`);
  if (!options.publish) return;

  const releaseEnvironment = find(`lazurio-app-${options.channel}`);
  const releasePolicy = yield* loadDeploymentPolicy(releaseEnvironment);
  const reviewRules = (releaseEnvironment?.protection_rules ?? []).filter(
    (rule) => rule.type === "required_reviewers",
  );
  const rule = reviewRules.length === 1 ? reviewRules[0] : undefined;
  const problem = environmentProblem(options.channel, {
    exists: releaseEnvironment !== undefined,
    reviewers: (rule?.reviewers ?? []).map((entry) => ({
      type: entry.type,
      id: entry.reviewer.id,
    })),
    preventSelfReview: rule?.prevent_self_review,
    deploymentPolicy: releasePolicy,
    adminsCanBypass: releaseEnvironment?.can_admins_bypass,
  });
  if (problem !== undefined) {
    return yield* new UnprotectedEnvironment({ problem });
  }
  yield* Effect.logInfo(`the Environment lazurio-app-${options.channel} protects the release`);
});
