import { notFound } from "next/navigation";

import { PrintableAttemptReport } from "@/components/quiz/quiz-workspace";
import { ownedPortableAttempt } from "@/lib/attempt-portability";
import { attemptReportTitle } from "@/lib/attempt-report-title";
import { getAttemptOutline, hydrateAssessmentResult } from "@/lib/attempts";
import type { AssessmentResult } from "@/lib/quiz";
import { requireTestAdministrator } from "@/lib/session";

export const metadata = { title: "Attempt report" };

export default async function AttemptReportPrintPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireTestAdministrator().catch(() => notFound());
  let owned;
  try {
    owned = ownedPortableAttempt(id, user.id);
  } catch (error) {
    if (error instanceof Error && error.message === "Attempt not found.") notFound();
    throw error;
  }
  const { attempt, set } = owned;
  if (attempt.status !== "graded" || !attempt.gradingJson) notFound();
  const result = hydrateAssessmentResult(JSON.parse(attempt.gradingJson) as AssessmentResult, {
    takerUsername: attempt.takerUsername,
    contributions: set.contributions,
  });
  const { disqualification, generalFeedback, examineeFeedback } = await getAttemptOutline(id);
  return (
    <PrintableAttemptReport
      title={attemptReportTitle(set)}
      result={result}
      outline={{ disqualification, generalFeedback, examineeFeedback }}
    />
  );
}
