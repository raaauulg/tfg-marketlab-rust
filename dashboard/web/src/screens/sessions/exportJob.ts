// One export of a recording, the same in the Worker (`export.worker.ts`) and, where Workers are not available, in
// the page: it opens the recording, decodes it and hands back the files.

import { blobSource, urlSource } from "../../core/recording/bytes";
import { RecordingReader } from "../../core/recording/reader";
import type { StudyDefinition } from "../../studies/types";
import { studiesCsv, tapeAndBook, type StudyChoice } from "./exports";

export type ExportKind = "tapeBook" | "studies";

export interface ExportRequest {
  id: number;
  kind: ExportKind;
  /** The recording: an absolute URL (read with ranges, or whole) or the file itself. */
  source: string | Blob;
  /** Stem of the names of the files written. */
  stem: string;
  studies?: StudyChoice[];
}

export interface ExportFile {
  name: string;
  blob: Blob;
}

export type ExportReply =
  | { id: number; type: "progress"; done: number; total: number }
  | { id: number; type: "done"; files: ExportFile[] }
  | { id: number; type: "error"; message: string };

const CSV = "text/csv;charset=utf-8";

/** Opens a recording from where the request says it is. */
export function openRecording(source: string | Blob): Promise<RecordingReader> {
  return RecordingReader.open(typeof source === "string" ? urlSource(source) : blobSource(source));
}

export async function runExport(
  request: ExportRequest,
  open: (source: string | Blob) => Promise<RecordingReader>,
  studies: ReadonlyMap<string, StudyDefinition>,
  reply: (message: ExportReply) => void,
): Promise<void> {
  try {
    const reader = await open(request.source);
    const progress = ({ done, total }: { done: number; total: number }) => reply({ id: request.id, type: "progress", done, total });
    if (request.kind === "tapeBook") {
      const out = await tapeAndBook(reader, progress);
      reply({
        id: request.id,
        type: "done",
        files: [
          { name: `${request.stem}.tape.csv`, blob: new Blob(out.tape, { type: CSV }) },
          { name: `${request.stem}.book.csv`, blob: new Blob(out.book, { type: CSV }) },
        ],
      });
    } else {
      const out = await studiesCsv(reader, studies, request.studies ?? [], progress);
      reply({ id: request.id, type: "done", files: [{ name: `${request.stem}.studies.csv`, blob: new Blob(out.lines, { type: CSV }) }] });
    }
  } catch (error) {
    reply({ id: request.id, type: "error", message: error instanceof Error ? error.message : String(error) });
  }
}
