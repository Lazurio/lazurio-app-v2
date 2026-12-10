import type { DownloadNote } from "../shared/bridge.ts";

// A download a page of Lazurio starts keeps Electron's own Save dialog, which never writes over a
// file without asking. One sentence in the strip says where the file goes and that it is there.

// Electron's states of a download (DownloadItem): under way, or how it ended.
export type DownloadState = "progressing" | "completed" | "cancelled" | "interrupted";

// How long the sentence stays once the download ended.
export const NOTE_AFTER_END_MS = 8_000;

// The file's and the folder's own names of the path the person chose, on either system's separators:
// the Save dialog may rename the file, so its suggested name says nothing.
const namesOf = (savePath: string): { readonly name: string; readonly folder: string } => {
  const parts = savePath.split(/[\\/]+/u).filter((part) => part !== "");
  return { name: parts.at(-1) ?? "", folder: parts.length < 2 ? "" : (parts.at(-2) ?? "") };
};

// The sentence for a download's state; none before a folder was chosen and none after a cancel.
export const noteOf = (state: DownloadState, savePath: string): DownloadNote | undefined => {
  if (state === "cancelled" || savePath === "") return undefined;
  const { name, folder } = namesOf(savePath);
  if (state === "progressing") return { phase: "saving", name, folder };
  if (state === "completed") return { phase: "saved", name, folder };
  return { phase: "failed", name, folder };
};

// Electron reports progress while its Save dialog is still open, with no path yet: the person chose
// once a path is set, or when the download ended (a cancel leaves none).
export const choiceMade = (savePath: string, ended: boolean): boolean => ended || savePath !== "";

// The strip's sentence belongs to the download that last got its folder. An older one that ends or
// is cancelled meanwhile leaves it alone; the owner's own end or cancel changes or clears it.
export interface DownloadShown {
  readonly owner: number;
  readonly note: DownloadNote | undefined;
  readonly ended: boolean;
  // Kept in the main process for Show in folder; the strip never gets it.
  readonly savePath: string;
}

export type DownloadEvent =
  | { readonly _tag: "Chosen"; readonly id: number; readonly savePath: string }
  | {
      readonly _tag: "Ended";
      readonly id: number;
      readonly state: Exclude<DownloadState, "progressing">;
      readonly savePath: string;
    };

export const nextShown = (
  shown: DownloadShown | undefined,
  event: DownloadEvent,
): DownloadShown | undefined => {
  if (event._tag === "Chosen") {
    const note = noteOf("progressing", event.savePath);
    return note === undefined
      ? shown
      : { owner: event.id, note, ended: false, savePath: event.savePath };
  }
  if (shown === undefined || shown.owner !== event.id) return shown;
  return {
    owner: event.id,
    note: noteOf(event.state, event.savePath),
    ended: true,
    savePath: event.savePath,
  };
};
