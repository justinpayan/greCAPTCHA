import { questionPdfSourceName } from "@/lib/question-pdf-filenames";

export function attemptReportTitle(set: { name: string | null; paperName: string; materialKind: string }): string {
  // Batch generation stores titles as "Batch name — Test name".
  const title = set.name?.split(" — ").at(-1)?.trim();
  return title || questionPdfSourceName({
    paperName: set.paperName,
    materialKind: set.materialKind === "code" ? "code" : "pdf",
  }).trim() || "Attempt report";
}
