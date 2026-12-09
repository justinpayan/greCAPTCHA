import type { QuestionSetOverview } from "@/lib/quiz";
import { uniquePdfFilenames } from "@/lib/pdf-filenames";

export const QUESTION_PDF_ZIP_NAME = "question-sets.zip";

type QuestionPdfSource = Pick<QuestionSetOverview, "paperName" | "materialKind">;

export function questionPdfSourceName({ paperName, materialKind }: QuestionPdfSource): string {
  return materialKind === "pdf" ? paperName.replace(/\.pdf$/i, "") : paperName;
}

export function questionPdfFilenames(
  sets: QuestionPdfSource[],
  withKey: boolean,
): string[] {
  return uniquePdfFilenames(sets.map(questionPdfSourceName), withKey ? "_answer_key.pdf" : "_questions.pdf", "question-set");
}
