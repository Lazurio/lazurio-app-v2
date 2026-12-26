import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient } from "effect/http";

import {
  buildEnvironmentProblem,
  checkReleaseEnvironment,
  environmentProblem,
  type BuildEnvironment,
  type DeploymentPolicyFacts,
  type DeploymentRefRule,
  type EnvironmentFacts,
  UnprotectedEnvironment,
} from "./release-environment.ts";

const reviewers = [16311043, 75844933, 270175568].map((id) => ({ type: "User", id }));

const customPolicy = (
  rules: ReadonlyArray<DeploymentRefRule>,
  truncated = false,
): DeploymentPolicyFacts => ({
  customBranchPolicies: true,
  protectedBranches: false,
  rules,
  ...(truncated ? { truncated: true } : {}),
});

const signingPolicy = customPolicy([
  { type: "branch", name: "main" },
  { type: "tag", name: "v*" },
]);
const nightlyPolicy = customPolicy([{ type: "branch", name: "main" }]);
const stablePolicy = customPolicy([{ type: "tag", name: "v*" }]);

const protectedStable: EnvironmentFacts = {
  exists: true,
  reviewers,
  preventSelfReview: true,
  deploymentPolicy: stablePolicy,
  adminsCanBypass: false,
};

const protectedNightly: EnvironmentFacts = {
  exists: true,
  reviewers: [],
  deploymentPolicy: nightlyPolicy,
  adminsCanBypass: true,
};

describe("environmentProblem", () => {
  // An administrator could otherwise start a waiting stable release without the approver.
  it("refuses stable when administrators may bypass its rules, or GitHub does not say", () => {
    for (const adminsCanBypass of [true, undefined]) {
      const environment = { ...protectedStable, adminsCanBypass };
      assert.isString(environmentProblem("stable", environment));
    }
  });

  it("lets a protected Environment with exact deployment refs publish", () => {
    assert.isUndefined(environmentProblem("stable", protectedStable));
    assert.isUndefined(environmentProblem("nightly", protectedNightly));
  });

  it("fails closed on a missing Environment, which GitHub would create unprotected", () => {
    assert.isString(environmentProblem("stable", { ...protectedStable, exists: false }));
    assert.isString(environmentProblem("nightly", { ...protectedNightly, exists: false }));
  });

  it("refuses any channel without a deployment policy or with protected_branches instead of custom policies", () => {
    const disallowed: ReadonlyArray<DeploymentPolicyFacts | undefined> = [
      undefined,
      { customBranchPolicies: false, protectedBranches: true, rules: [] },
      {
        customBranchPolicies: true,
        protectedBranches: true,
        rules: [{ type: "branch", name: "main" }],
      },
      { customBranchPolicies: false, protectedBranches: false, rules: [] },
    ];
    for (const deploymentPolicy of disallowed) {
      assert.isString(environmentProblem("stable", { ...protectedStable, deploymentPolicy }));
      assert.isString(environmentProblem("nightly", { ...protectedNightly, deploymentPolicy }));
    }
  });

  it("refuses wildcard '*', wrong ref types, extra patterns, missing patterns, and truncated pages (#31)", () => {
    const badNightly: ReadonlyArray<DeploymentPolicyFacts> = [
      customPolicy([{ type: "branch", name: "*" }]),
      customPolicy([{ type: "tag", name: "*" }]),
      customPolicy([{ type: "tag", name: "main" }]),
      customPolicy([{ type: "tag", name: "v*" }]),
      customPolicy([
        { type: "branch", name: "main" },
        { type: "branch", name: "*" },
      ]),
      customPolicy([
        { type: "branch", name: "main" },
        { type: "tag", name: "v*" },
      ]),
      customPolicy([]),
      customPolicy([{ type: "branch", name: "main" }], true),
    ];
    for (const deploymentPolicy of badNightly) {
      assert.isString(
        environmentProblem("nightly", { ...protectedNightly, deploymentPolicy }),
        JSON.stringify(deploymentPolicy),
      );
    }

    const badStable: ReadonlyArray<DeploymentPolicyFacts> = [
      customPolicy([{ type: "tag", name: "*" }]),
      customPolicy([{ type: "branch", name: "*" }]),
      customPolicy([{ type: "branch", name: "v*" }]),
      customPolicy([{ type: "branch", name: "main" }]),
      customPolicy([
        { type: "tag", name: "v*" },
        { type: "branch", name: "main" },
      ]),
      customPolicy([
        { type: "tag", name: "v*" },
        { type: "tag", name: "*" },
      ]),
      customPolicy([]),
      customPolicy([{ type: "tag", name: "v*" }], true),
    ];
    for (const deploymentPolicy of badStable) {
      assert.isString(
        environmentProblem("stable", { ...protectedStable, deploymentPolicy }),
        JSON.stringify(deploymentPolicy),
      );
    }
  });

  it("accepts any order but rejects missing, duplicate, team and extra reviewers", () => {
    const check = (entries: EnvironmentFacts["reviewers"]) =>
      environmentProblem("stable", { ...protectedStable, reviewers: entries });
    assert.isUndefined(check([...reviewers].reverse()));
    assert.isString(check([]));
    assert.isString(check([...reviewers, { type: "User", id: 1 }]));
    for (const { id } of reviewers) {
      const remaining = reviewers.filter((user) => user.id !== id);
      assert.isString(check(remaining));
      assert.isString(check([...remaining, { type: "Team", id }]));
      assert.isString(check([...remaining, { type: "User", id: 1 }]));
      assert.isString(check([...remaining, ...remaining.slice(0, 1)]));
    }
  });

  it("refuses stable if self-review is allowed or unknown", () => {
    for (const preventSelfReview of [false, undefined]) {
      assert.isString(environmentProblem("stable", { ...protectedStable, preventSelfReview }));
    }
  });
});

describe("buildEnvironmentProblem", () => {
  // GitHub would create a missing one without rules, before the Owner sets them (#29).
  it("fails closed on a missing build Environment", () => {
    for (const name of [
      "lazurio-app-signing",
      "lazurio-app-unsigned",
    ] as ReadonlyArray<BuildEnvironment>) {
      assert.isString(
        buildEnvironmentProblem(name, { exists: false, deploymentPolicy: signingPolicy }),
      );
    }
  });

  it("refuses the signing Environment without exact main + v* deployment policies (#31)", () => {
    const badPolicies: ReadonlyArray<DeploymentPolicyFacts | undefined> = [
      undefined,
      { customBranchPolicies: false, protectedBranches: true, rules: [] },
      customPolicy([{ type: "branch", name: "*" }]),
      customPolicy([{ type: "tag", name: "*" }]),
      customPolicy([{ type: "branch", name: "main" }]),
      customPolicy([{ type: "tag", name: "v*" }]),
      customPolicy([
        { type: "tag", name: "main" },
        { type: "branch", name: "v*" },
      ]),
      customPolicy([
        { type: "branch", name: "main" },
        { type: "branch", name: "main" },
      ]),
      customPolicy([
        { type: "branch", name: "main" },
        { type: "tag", name: "v*" },
        { type: "branch", name: "*" },
      ]),
      customPolicy(
        [
          { type: "branch", name: "main" },
          { type: "tag", name: "v*" },
        ],
        true,
      ),
    ];
    for (const deploymentPolicy of badPolicies) {
      assert.isString(
        buildEnvironmentProblem("lazurio-app-signing", { exists: true, deploymentPolicy }),
        JSON.stringify(deploymentPolicy),
      );
    }
    assert.isUndefined(
      buildEnvironmentProblem("lazurio-app-unsigned", {
        exists: true,
        deploymentPolicy: undefined,
      }),
    );
  });

  it("lets a build name a set-up Environment regardless of rule order", () => {
    assert.isUndefined(
      buildEnvironmentProblem("lazurio-app-signing", {
        exists: true,
        deploymentPolicy: signingPolicy,
      }),
    );
    assert.isUndefined(
      buildEnvironmentProblem("lazurio-app-signing", {
        exists: true,
        deploymentPolicy: customPolicy([
          { type: "tag", name: "v*" },
          { type: "branch", name: "main" },
        ]),
      }),
    );
    assert.isUndefined(
      buildEnvironmentProblem("lazurio-app-unsigned", {
        exists: true,
        deploymentPolicy: undefined,
      }),
    );
  });
});

interface FakeGitHubState {
  readonly environments: ReadonlyArray<{
    readonly name: string;
    readonly protection_rules: ReadonlyArray<{
      readonly type: string;
      readonly prevent_self_review?: boolean;
      readonly reviewers?: ReadonlyArray<{
        readonly type: string;
        readonly reviewer: { readonly id: number };
      }>;
    }>;
    readonly deployment_branch_policy: {
      readonly protected_branches: boolean;
      readonly custom_branch_policies: boolean;
    } | null;
    readonly can_admins_bypass?: boolean;
  }>;
  readonly policiesByEnvironment: Readonly<
    Record<
      string,
      {
        readonly total_count: number;
        readonly branch_policies: ReadonlyArray<DeploymentRefRule>;
      }
    >
  >;
}

const makeFakeGitHubLayer = (state: FakeGitHubState, requestedUrls: Array<string>) => {
  const fakeFetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requestedUrls.push(url);
    if (url === "https://api.github.com/repos/Lazurio/lazurio-app-v2/environments?per_page=100") {
      return new Response(JSON.stringify({ environments: state.environments }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const policyMatch =
      /^https:\/\/api\.github\.com\/repos\/Lazurio\/lazurio-app-v2\/environments\/([^/]+)\/deployment-branch-policies\?per_page=100$/u.exec(
        url,
      );
    if (policyMatch?.[1] !== undefined) {
      const envName = decodeURIComponent(policyMatch[1]);
      const payload = state.policiesByEnvironment[envName];
      if (payload !== undefined) {
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
    }
    return new Response(JSON.stringify({ message: `unexpected URL: ${url}` }), { status: 404 });
  };
  return FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fakeFetch)));
};

const validGitHubState = (): FakeGitHubState => ({
  environments: [
    {
      name: "lazurio-app-signing",
      protection_rules: [],
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      can_admins_bypass: true,
    },
    {
      name: "lazurio-app-unsigned",
      protection_rules: [],
      deployment_branch_policy: null,
      can_admins_bypass: true,
    },
    {
      name: "lazurio-app-nightly",
      protection_rules: [],
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      can_admins_bypass: true,
    },
    {
      name: "lazurio-app-stable",
      protection_rules: [
        {
          type: "required_reviewers",
          prevent_self_review: true,
          reviewers: reviewers.map(({ type, id }) => ({ type, reviewer: { id } })),
        },
      ],
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      can_admins_bypass: false,
    },
  ],
  policiesByEnvironment: {
    "lazurio-app-signing": {
      total_count: 2,
      branch_policies: [
        { type: "branch", name: "main" },
        { type: "tag", name: "v*" },
      ],
    },
    "lazurio-app-nightly": {
      total_count: 1,
      branch_policies: [{ type: "branch", name: "main" }],
    },
    "lazurio-app-stable": {
      total_count: 1,
      branch_policies: [{ type: "tag", name: "v*" }],
    },
  },
});

describe("checkReleaseEnvironment (GitHub API wiring)", () => {
  it.effect("passes when signing and release Environments match exact required refs", () =>
    Effect.gen(function* () {
      const requested: Array<string> = [];
      const base = {
        repository: "Lazurio/lazurio-app-v2",
        token: Redacted.make("test-token"),
        build: "lazurio-app-signing" as const,
        publish: true,
      };
      yield* checkReleaseEnvironment({ ...base, channel: "nightly" }).pipe(
        Effect.provide(makeFakeGitHubLayer(validGitHubState(), requested)),
      );
      yield* checkReleaseEnvironment({ ...base, channel: "stable" }).pipe(
        Effect.provide(makeFakeGitHubLayer(validGitHubState(), requested)),
      );
      assert.include(
        requested,
        "https://api.github.com/repos/Lazurio/lazurio-app-v2/environments/lazurio-app-signing/deployment-branch-policies?per_page=100",
      );
      assert.include(
        requested,
        "https://api.github.com/repos/Lazurio/lazurio-app-v2/environments/lazurio-app-nightly/deployment-branch-policies?per_page=100",
      );
      assert.include(
        requested,
        "https://api.github.com/repos/Lazurio/lazurio-app-v2/environments/lazurio-app-stable/deployment-branch-policies?per_page=100",
      );
    }),
  );

  it.effect("rejects disabled, missing, or ambiguous self-review protection on stable", () =>
    Effect.gen(function* () {
      const base = validGitHubState();
      const rule = {
        type: "required_reviewers",
        reviewers: reviewers.map(({ type, id }) => ({ type, reviewer: { id } })),
      };
      const protectedRule = { ...rule, prevent_self_review: true };
      for (const rules of [
        [rule],
        [{ ...rule, prevent_self_review: false }],
        [protectedRule, protectedRule],
      ]) {
        const state = {
          ...base,
          environments: base.environments.map((env) =>
            env.name === "lazurio-app-stable" ? { ...env, protection_rules: rules } : env,
          ),
        };
        const error = yield* checkReleaseEnvironment({
          channel: "stable",
          repository: "Lazurio/lazurio-app-v2",
          token: Redacted.make("test-token"),
          build: "lazurio-app-signing",
          publish: true,
        }).pipe(Effect.provide(makeFakeGitHubLayer(state, [])), Effect.flip);
        assert.instanceOf(error, UnprotectedEnvironment);
      }
    }),
  );

  it.effect("refuses a wildcard '*' policy on lazurio-app-signing, nightly, or stable (#31)", () =>
    Effect.gen(function* () {
      const base = validGitHubState();
      const wildcardCases = [
        {
          label: "signing *",
          channel: "nightly" as const,
          publish: false,
          state: {
            ...base,
            policiesByEnvironment: {
              ...base.policiesByEnvironment,
              "lazurio-app-signing": {
                total_count: 1,
                branch_policies: [{ type: "branch", name: "*" }],
              },
            },
          },
        },
        {
          label: "nightly *",
          channel: "nightly" as const,
          publish: true,
          state: {
            ...base,
            policiesByEnvironment: {
              ...base.policiesByEnvironment,
              "lazurio-app-nightly": {
                total_count: 1,
                branch_policies: [{ type: "branch", name: "*" }],
              },
            },
          },
        },
        {
          label: "stable *",
          channel: "stable" as const,
          publish: true,
          state: {
            ...base,
            policiesByEnvironment: {
              ...base.policiesByEnvironment,
              "lazurio-app-stable": {
                total_count: 1,
                branch_policies: [{ type: "tag", name: "*" }],
              },
            },
          },
        },
      ];

      for (const testCase of wildcardCases) {
        const error = yield* checkReleaseEnvironment({
          channel: testCase.channel,
          repository: "Lazurio/lazurio-app-v2",
          token: Redacted.make("test-token"),
          build: "lazurio-app-signing",
          publish: testCase.publish,
        }).pipe(Effect.provide(makeFakeGitHubLayer(testCase.state, [])), Effect.flip);
        assert.instanceOf(error, UnprotectedEnvironment, testCase.label);
        assert.include(error.problem, '"*"', testCase.label);
      }
    }),
  );

  it.effect("fails closed when deployment-branch-policies total_count exceeds returned page", () =>
    Effect.gen(function* () {
      const base = validGitHubState();
      const truncated: FakeGitHubState = {
        ...base,
        policiesByEnvironment: {
          ...base.policiesByEnvironment,
          "lazurio-app-signing": {
            total_count: 3,
            branch_policies: [
              { type: "branch", name: "main" },
              { type: "tag", name: "v*" },
            ],
          },
        },
      };
      const error = yield* checkReleaseEnvironment({
        channel: "nightly",
        repository: "Lazurio/lazurio-app-v2",
        token: Redacted.make("test-token"),
        build: "lazurio-app-signing",
        publish: false,
      }).pipe(Effect.provide(makeFakeGitHubLayer(truncated, [])), Effect.flip);
      assert.instanceOf(error, UnprotectedEnvironment);
      assert.include(error.problem, "more deployment branch/tag policies");
    }),
  );

  it.effect("skips policy lookup for lazurio-app-unsigned when publish is false", () =>
    Effect.gen(function* () {
      const requested: Array<string> = [];
      yield* checkReleaseEnvironment({
        channel: "nightly",
        repository: "Lazurio/lazurio-app-v2",
        token: Redacted.make("test-token"),
        build: "lazurio-app-unsigned",
        publish: false,
      }).pipe(Effect.provide(makeFakeGitHubLayer(validGitHubState(), requested)));
      assert.deepStrictEqual(requested, [
        "https://api.github.com/repos/Lazurio/lazurio-app-v2/environments?per_page=100",
      ]);
    }),
  );
});
