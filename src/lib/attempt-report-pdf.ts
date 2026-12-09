import "server-only";

import { renderPrintPdfs } from "@/lib/question-pdf-renderer";

export function renderAttemptReportPdfs(ids: string[], sessionCookie: string, signal: AbortSignal) {
  return renderPrintPdfs(
    ids.map((id) => `/attempt/${encodeURIComponent(id)}/report/print`),
    ".attempt-print-report .neutral-result",
    sessionCookie,
    signal,
  );
}
