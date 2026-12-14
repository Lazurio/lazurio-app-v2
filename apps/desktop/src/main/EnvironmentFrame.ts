import type { SwitcherEnvironment } from "./EnvironmentSwitcher.ts";

// The 0248 frame of the unified window (decision 0248, screens 07 and 08 of
// docs/prototype/unified-window): red around someone else's Environment the person services, blue
// around a Team Environment the person shares; none around the person's own. Red wins: a serviced
// Team Environment is someone else's first.

export interface EnvironmentFrame {
  readonly tone: "blue" | "red";
  // The Environment as the frame's label names it, its Organization after it.
  readonly environment: string;
}

// The frame's width and its tones, as the prototype's `.frame-0248`.
export const FRAME_WIDTH = 3;
export const FRAME_COLOR = { blue: "#3e63dd", red: "#e5484d" } as const;

// The Environment as the frame's label names it: its name, its Organization after it.
export const labelOf = (environment: Pick<SwitcherEnvironment, "name" | "organization">): string =>
  environment.organization === undefined
    ? environment.name
    : `${environment.name} · ${environment.organization}`;

export const frameOf = (environment: SwitcherEnvironment | undefined): EnvironmentFrame | null => {
  if (environment === undefined) return null;
  const label = labelOf(environment);
  if (environment.access === "service") return { tone: "red", environment: label };
  if (environment.kind === "team") return { tone: "blue", environment: label };
  return null;
};
