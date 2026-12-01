import { downloadAttachment } from "@/lib/download-attachment";

type QuestionPdfDownload =
  | { format: "zip"; ids: string[] }
  | { format: "pdf"; ids: [string]; withKey: boolean };

export async function downloadQuestionPdfs(selection: QuestionPdfDownload) {
  const response = await fetch("/api/export/questions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(selection),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.error ?? "Unable to prepare the question PDFs.");
  }

  await downloadAttachment(response, "Unable to prepare the question PDFs.");
}
