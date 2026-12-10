import { assert, describe, it } from "@effect/vitest";

import { messages } from "./messages.ts";
import { labelNamesFailed, readableNow, updateNoteOf } from "./updateNote.ts";

const text = messages.en;
const ready = (version: string) =>
  ({ channel: "latest", installsAtStart: true, state: { phase: "ready", version } }) as const;
const idle = { channel: "latest", state: { phase: "idle" } } as const;

describe("updateNoteOf", () => {
  it("speaks of the ready update, where it installs", () => {
    assert.deepStrictEqual(updateNoteOf({ updateWaits: null, updates: ready("0.1.14") }, text), {
      version: "0.1.14",
      reason: "ready",
      sentence: "Lazurio App 0.1.14 installs the next time Lazurio App starts.",
    });
  });

  it("speaks of an update that did not install, also when it is ready again", () => {
    const waits = { version: "0.1.14", reason: "failed" } as const;
    for (const updates of [idle, ready("0.1.14")]) {
      assert.deepStrictEqual(updateNoteOf({ updateWaits: waits, updates }, text), {
        version: "0.1.14",
        reason: "failed",
        sentence: "Lazurio App 0.1.14 did not install.",
      });
    }
  });

  // The label's Update installs the ready one: it names that one, and says the failed one beside.
  it("names a newer ready update, not the one that did not install before", () => {
    const note = updateNoteOf(
      { updateWaits: { version: "0.1.14", reason: "administrator" }, updates: ready("0.1.15") },
      text,
    );
    assert.strictEqual(note.version, "0.1.15");
    assert.strictEqual(note.reason, "ready");
    assert.include(note.sentence, "Lazurio App 0.1.14 is waiting to install");
    assert.include(note.sentence, "Lazurio App 0.1.15 installs the next time");
  });
});

describe("labelNamesFailed", () => {
  const waits = { version: "0.1.14", reason: "failed" } as const;
  it("is true when the label names the version that did not install", () => {
    const note = updateNoteOf({ updateWaits: waits, updates: idle }, text);
    assert.isTrue(labelNamesFailed(note, waits));
  });

  it("is false when a newer ready update takes the label and the failure is only in the bubble", () => {
    const note = updateNoteOf({ updateWaits: waits, updates: ready("0.1.15") }, text);
    assert.strictEqual(note.version, "0.1.15");
    assert.isFalse(labelNamesFailed(note, waits));
  });

  it("is false without an update that did not install", () => {
    const note = updateNoteOf({ updateWaits: null, updates: ready("0.1.15") }, text);
    assert.isFalse(labelNamesFailed(note, null));
  });
});

describe("readableNow", () => {
  const element = (visible: boolean) => ({ checkVisibility: () => visible });
  it("needs a visible page and an element no style hides", () => {
    assert.isTrue(readableNow({ visibilityState: "visible" }, element(true)));
    // A narrow strip hides the label's version beside an action (styles.css, max-width 559px).
    assert.isFalse(readableNow({ visibilityState: "visible" }, element(false)));
    assert.isFalse(readableNow({ visibilityState: "hidden" }, element(true)));
  });
});
