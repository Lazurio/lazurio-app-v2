import { assert, describe, it } from "@effect/vitest";

import { isSwitcherShortcut, type ShortcutInput } from "./EnvironmentShortcut.ts";

const key = (input: Partial<ShortcutInput>): ShortcutInput => ({
  type: "keyDown",
  key: "E",
  code: "KeyE",
  control: false,
  meta: false,
  alt: false,
  shift: true,
  isAutoRepeat: false,
  ...input,
});

describe("the Environment switcher's shortcut", () => {
  it.each([
    { case: "Cmd+Shift+E on a Mac", input: key({ meta: true }), mac: true },
    { case: "Ctrl+Shift+E elsewhere", input: key({ control: true }), mac: false },
    // A Czech layout's E, a Cyrillic layout's У: the same key's place.
    { case: "another layout's letter", input: key({ key: "У", control: true }), mac: false },
  ])("is $case", ({ input, mac }) => {
    assert.isTrue(isSwitcherShortcut(input, mac));
  });

  it.each([
    { case: "Ctrl+Shift+E on a Mac", input: key({ control: true }), mac: true },
    { case: "Cmd+Shift+E elsewhere", input: key({ meta: true }), mac: false },
    { case: "without Shift", input: key({ control: true, shift: false }), mac: false },
    { case: "with Alt", input: key({ control: true, alt: true }), mac: false },
    { case: "with both Ctrl and Cmd", input: key({ control: true, meta: true }), mac: true },
    { case: "a key held down", input: key({ control: true, isAutoRepeat: true }), mac: false },
    { case: "the key's release", input: key({ control: true, type: "keyUp" }), mac: false },
    { case: "another key", input: key({ control: true, key: "D", code: "KeyD" }), mac: false },
  ])("is not $case", ({ input, mac }) => {
    assert.isFalse(isSwitcherShortcut(input, mac));
  });
});
