// The Worker that decodes a recording for its CSV exports, so that a long recording does not hold up the page.
// It takes `ExportRequest` messages and answers with progress and, at the end, the files as Blobs.

import { STUDIES } from "../../studies/registry";
import { openRecording, runExport, type ExportReply, type ExportRequest } from "./exportJob";

const scope = self as unknown as { postMessage(message: ExportReply): void; onmessage: ((event: MessageEvent<ExportRequest>) => void) | null };

scope.onmessage = (event) => {
  void runExport(event.data, openRecording, STUDIES, (reply) => scope.postMessage(reply));
};
