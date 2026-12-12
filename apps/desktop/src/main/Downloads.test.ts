import { assert, describe, it } from "@effect/vitest";

import { choiceMade, nextShown, noteOf, type DownloadShown } from "./Downloads.ts";

describe("Downloads", () => {
  it("names the file and the folder the person chose, renamed or not, by their names only", () => {
    // Saved as report.md though the page suggested notes.md: the chosen path says it.
    assert.deepStrictEqual(noteOf("progressing", "/Users/a/Downloads/report.md"), {
      phase: "saving",
      name: "report.md",
      folder: "Downloads",
    });
    assert.deepStrictEqual(noteOf("completed", "C:\\Users\\a\\Documents\\notes.md"), {
      phase: "saved",
      name: "notes.md",
      folder: "Documents",
    });
    assert.deepStrictEqual(noteOf("interrupted", "/tmp/x/notes.md"), {
      phase: "failed",
      name: "notes.md",
      folder: "x",
    });
  });

  it("says nothing after a cancel or before a folder was chosen", () => {
    assert.isUndefined(noteOf("cancelled", "/Users/a/Downloads/notes.md"));
    assert.isUndefined(noteOf("progressing", ""));
  });

  it("waits for the Save dialog: progress with no path yet is no choice, its end is", () => {
    // Electron reports progress while its dialog is open, before the person chose anything.
    assert.isFalse(choiceMade("", false));
    assert.isTrue(choiceMade("/Users/a/Downloads/notes.md", false));
    // A cancel ends with no path; the empty tab still closes then.
    assert.isTrue(choiceMade("", true));
  });

  it("keeps the sentence with the download that last got its folder", () => {
    const steps: Array<DownloadShown | undefined> = [];
    let shown: DownloadShown | undefined;
    const apply = (event: Parameters<typeof nextShown>[1]) => {
      shown = nextShown(shown, event);
      steps.push(shown);
    };
    apply({ _tag: "Chosen", id: 1, savePath: "/d/Downloads/a.md" });
    apply({ _tag: "Chosen", id: 2, savePath: "/d/Downloads/b.md" });
    // A ends, then is no longer the one the strip speaks of: B stays.
    apply({ _tag: "Ended", id: 1, state: "completed", savePath: "/d/Downloads/a.md" });
    assert.strictEqual(shown?.owner, 2);
    assert.deepStrictEqual(shown?.note, { phase: "saving", name: "b.md", folder: "Downloads" });
    // A cancel of an older download clears nothing either.
    apply({ _tag: "Ended", id: 1, state: "cancelled", savePath: "" });
    assert.strictEqual(shown?.note?.name, "b.md");
    // B ends: its own sentence says so.
    apply({ _tag: "Ended", id: 2, state: "completed", savePath: "/d/Downloads/b.md" });
    assert.deepStrictEqual(shown, {
      owner: 2,
      note: { phase: "saved", name: "b.md", folder: "Downloads" },
      ended: true,
      savePath: "/d/Downloads/b.md",
    });
    assert.strictEqual(steps.length, 5);
  });

  it("clears the sentence when its own download is cancelled, and keeps it for a dialog cancelled before", () => {
    let shown = nextShown(undefined, { _tag: "Chosen", id: 3, savePath: "/d/Downloads/c.md" });
    shown = nextShown(shown, {
      _tag: "Ended",
      id: 3,
      state: "cancelled",
      savePath: "/d/Downloads/c.md",
    });
    assert.deepStrictEqual(shown, {
      owner: 3,
      note: undefined,
      ended: true,
      savePath: "/d/Downloads/c.md",
    });
    // A Save dialog cancelled before any folder: no sentence ever, nothing to clear.
    const before = nextShown(undefined, { _tag: "Chosen", id: 4, savePath: "" });
    assert.isUndefined(before);
    assert.isUndefined(
      nextShown(before, { _tag: "Ended", id: 4, state: "cancelled", savePath: "" }),
    );
  });
});
