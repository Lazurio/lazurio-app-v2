import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// The app-specific v1 wire format. This diagnostic projection deliberately returns no
// addresses, app links, grants or catalog inputs. Only Auth projects the optional kind.
const Id = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u),
);
const Label = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/u));
const View = Schema.Struct({
  id: Id,
  kind: Schema.optionalKey(Schema.Literals(["personal", "work", "team"])),
  baseHost: Schema.String.check(Schema.isPattern(/^(?:[a-z0-9][a-z0-9-]{0,62}\.){2}lazurio\.io$/u)),
  apps: Schema.Array(Label).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(16),
    Schema.makeFilter((apps) => apps.every((app, index) => (apps[index - 1] ?? "") < app)),
  ),
  state: Schema.Literals(["active", "prepared", "retired"]),
});

const row = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Union([
    Schema.Struct({ ...fields, record: Schema.Literal("valid"), environment: View }),
    Schema.Struct({
      ...fields,
      record: Schema.Literal("invalid"),
      environment: Schema.optionalKey(Schema.Struct({ id: Id })),
    }),
    Schema.Struct({ ...fields, record: Schema.Literal("absent") }),
  ]);

const decode = Schema.decodeUnknownOption(
  Schema.Struct({
    schema: Schema.Literal("lazurio.environment-directory.v1"),
    environments: Schema.Array(row({ organizationId: Id })),
    personal: Schema.optionalKey(
      Schema.Array(row({})).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
    ),
  }),
  { onExcessProperty: "error" },
);

// Keep row order (assignments first, then legacy personal gateways). Only a read with
// zero rows is an empty directory. HTTP failures take precedence over any response body.
export const classifyDirectory = (status: number, body: unknown) => {
  if (status === 401) return { status: "unauthorized" } as const;
  if (status === 403) return { status: "insufficient-scope" } as const;
  if (status === 400 || status === 404) return { status: "request-error" } as const;
  if (status !== 200) return { status: "unavailable" } as const;

  const result = decode(body);
  if (Option.isNone(result)) return { status: "malformed" } as const;
  const { environments, personal = [] } = result.value;
  // Old gateways are confined to the personal zone. This checks the declared list,
  // never infers a kind from a hostname (native personal assignments also exist).
  if (
    personal.some(
      (entry) =>
        entry.record === "valid" && !entry.environment.baseHost.endsWith(".personal.lazurio.io"),
    )
  ) {
    return { status: "malformed" } as const;
  }
  const entries = [...environments, ...personal];
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const entry of entries) {
    if (entry.record === "absent" || !entry.environment) continue;
    const { id } = entry.environment;
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }

  const rows = entries.map((entry, index) => {
    if (entry.record !== "valid") return entry.record;
    const { id, apps, state, kind } = entry.environment;
    if (duplicates.has(id)) return "duplicate";
    if (index >= environments.length) return "display-only";
    if (state !== "active") return "inactive";
    if (!apps.includes("t3code")) return "no-chat";
    return kind === undefined ? "missing-kind" : "chat-with-kind";
  });
  return { status: "read", rows } as const;
};

// Share the closed v1 shapes with the opt-in decoder before the diagnostic projection.
export { View as DirectoryView, row as directoryRow };
