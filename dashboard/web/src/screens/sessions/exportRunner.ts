// The exports as the page runs them: the recording and its specification are fetched in the page; the CSV files are
// decoded in a Worker (`export.worker.ts`), or in the page where a Worker cannot be started. Every file is handed to
// the browser as a download.

import type { RecordingRow } from "../../core/api";
import { urlSource } from "../../core/recording/bytes";
import { RecordingReader } from "../../core/recording/reader";
import { exportStem } from "./library";
import { specText, type StudyChoice } from "./exports";
import { STUDIES } from "../../studies/registry";
import { openRecording, runExport, type ExportFile, type ExportKind, type ExportReply, type ExportRequest } from "./exportJob";

export type ExportChoice = "mlrec" | "spec" | "tapeBook" | "studies";
export const EXPORT_CHOICES: readonly ExportChoice[] = ["mlrec", "spec", "tapeBook", "studies"];

/** The absolute URL of a recording, for a Worker (whose relative URLs would resolve against its own script). */
export function absoluteUrl(url: string): string {
  try {
    return new URL(url, typeof document !== "undefined" ? document.baseURI : "http://localhost/").href;
  } catch {
    return url;
  }
}

/** Hands a file to the browser as a download. */
export function saveFile(blob: Blob, name: string): void {
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = name;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 30_000);
}

/** Downloads a recording as it is, from its URL (the browser fetches it; nothing is held in the page). */
export function downloadRecording(row: RecordingRow, url: string): void {
  const link = document.createElement("a");
  link.href = url;
  link.download = row.name;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/** The specification in the header of a recording, read with a range request (or whole, on a plain file server). */
export async function specFile(row: RecordingRow, url: string): Promise<ExportFile> {
  const reader = await RecordingReader.open(urlSource(absoluteUrl(url)));
  const description = typeof row.description === "string" ? row.description : typeof reader.header.description === "string" ? reader.header.description : null;
  return { name: `${exportStem(row)}.spec.json`, blob: new Blob([specText(reader.hello, description)], { type: "application/json" }) };
}

let worker: Worker | null = null;
let workerFailed = false;
let nextId = 1;
const waiting = new Map<number, { progress(done: number, total: number): void; done(files: ExportFile[]): void; fail(error: Error): void }>();

function startWorker(): Worker | null {
  if (worker || workerFailed) return worker;
  try {
    worker = new Worker(new URL("./export.worker.ts", import.meta.url), { type: "module", name: "marketlab-export" });
    worker.onmessage = (event: MessageEvent<ExportReply>) => {
      const reply = event.data;
      const job = waiting.get(reply.id);
      if (!job) return;
      if (reply.type === "progress") job.progress(reply.done, reply.total);
      else {
        waiting.delete(reply.id);
        if (reply.type === "done") job.done(reply.files);
        else job.fail(new Error(reply.message));
      }
    };
    worker.onerror = (event) => {
      event.preventDefault();
      workerFailed = true;
      worker?.terminate();
      worker = null;
      for (const [id, job] of waiting) {
        waiting.delete(id);
        job.fail(new Error(event.message || "the export worker stopped"));
      }
    };
  } catch {
    workerFailed = true;
    worker = null;
  }
  return worker;
}

/** Decodes a recording into CSV files (`tapeBook`: two files; `studies`: one), with its progress (chunks read). */
export async function decodeExport(kind: ExportKind, row: RecordingRow, url: string, studies: StudyChoice[], onProgress: (fraction: number) => void): Promise<ExportFile[]> {
  const request: ExportRequest = { id: nextId++, kind, source: absoluteUrl(url), stem: exportStem(row), studies };
  const running = startWorker();
  if (running) {
    return new Promise<ExportFile[]>((done, fail) => {
      waiting.set(request.id, { progress: (d, total) => onProgress(total > 0 ? d / total : 0), done, fail });
      running.postMessage(request);
    });
  }
  // No Worker here: the same job in the page.
  return new Promise<ExportFile[]>((done, fail) => {
    void runExport(request, openRecording, STUDIES, (reply) => {
      if (reply.type === "progress") onProgress(reply.total > 0 ? reply.done / reply.total : 0);
      else if (reply.type === "done") done(reply.files);
      else fail(new Error(reply.message));
    });
  });
}
