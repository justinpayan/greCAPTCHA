import "server-only";

import { and, eq } from "drizzle-orm";

import { db } from "@/db";
import { attemptAnswers, attempts } from "@/db/schema";
import { buildResult, hydrateAssessmentResult, loadAttemptContext } from "@/lib/attempts";
import { backupInBackground } from "@/lib/backup";
import { locateEvidence } from "@/lib/evidence";
import { parseBundle } from "@/lib/code-bundle";
import { type GenerationMaterial, gradeFreeResponseBlock } from "@/lib/openrouter";
import { readManuscript } from "@/lib/manuscripts";
import { applyFolderRubrics, type FolderRubricSnapshot } from "@/lib/folder-rubrics";
import { ownedTestFolder } from "@/lib/test-folders";
import { type AssessmentResult, endpointOf, type PdfEngine, type StoredFreeResponseQuestion } from "@/lib/quiz";

/**
 * Grades every free-response block, writes the assessment result, and marks the attempt
 * graded. Reachable from the final answer submission and from the summary page, so an
 * attempt whose grading call failed can be finalized without re-answering anything.
 */
async function finalizeAttempt(
  input: Awaited<ReturnType<typeof loadAttemptContext>>,
  credential: string | (() => Promise<string>),
  canCommit: () => boolean,
) {
  const allAnswers = await db
    .select()
    .from(attemptAnswers)
    .where(eq(attemptAnswers.attemptId, input.attempt.id));

  const answerByQuestion = new Map(allAnswers.map((answer) => [answer.questionId, answer]));
  if (input.order.some((questionId) => !answerByQuestion.get(questionId)?.submittedAt)) {
    throw new Error("The attempt still has unanswered questions.");
  }
  const updatedAnswers = new Map<string, { score: number; feedbackJson: string }>();
  const freeByBlock = new Map<string, StoredFreeResponseQuestion[]>();
  for (const question of input.questions) {
    if (question.type !== "free_response") continue;
    freeByBlock.set(question.blockId, [...(freeByBlock.get(question.blockId) ?? []), question]);
  }

  let material: GenerationMaterial | undefined;
  let apiKey: string | undefined;
  for (const blockQuestions of freeByBlock.values()) {
    // A skipped question, or one the overall budget never reached, already holds its score and
    // feedback, so it is withheld from the grader: an empty response marked against a rubric is
    // a wasted call and an invitation to award partial credit for nothing. A block with nothing
    // gradable makes no request at all.
    const questions = blockQuestions.filter((question) => {
      const answer = answerByQuestion.get(question.id);
      return !answer?.skipped && !answer?.timedOut;
    });
    if (questions.length === 0) continue;
    apiKey ??= typeof credential === "function" ? await credential() : credential;
    // Read once, on the first block that needs grading: graded against the same stored material
    // the questions were generated from.
    material ??=
      input.set.materialKind === "code"
        ? { kind: "code", bundle: parseBundle(readManuscript(input.set.id, "code")) }
        : {
            kind: "pdf",
            file: new File([new Uint8Array(readManuscript(input.set.id))], input.set.paperName, {
              type: "application/pdf",
            }),
            pdfEngine: input.set.pdfEngine as PdfEngine,
          };

    const responses: Record<string, string> = {};
    for (const question of questions) {
      const answer = answerByQuestion.get(question.id);
      responses[question.id] = answer
        ? ((JSON.parse(answer.answerJson ?? "{}") as { response?: string }).response ?? "")
        : "";
    }
    const grades = await gradeFreeResponseBlock({
      apiKey,
      modelId: input.set.modelId,
      material,
      questions,
      answers: responses,
      gradingInstructions: input.set.gradingInstructions ?? "",
      endpoint: endpointOf(input.set),
    });
    // Only apply grades for questions actually sent. A model that echoes an ID it was not
    // given must not be able to overwrite a skipped question's score.
    const gradable = new Set(questions.map((question) => question.id));
    for (const grade of grades.grades) {
      if (!gradable.has(grade.questionId)) continue;
      const response = responses[grade.questionId] ?? "";
      // The score is the rubric's own arithmetic: points awarded across its criteria, which
      // total 100, rather than a separate number the model might not reconcile with them.
      const awarded = grade.criteria.reduce((sum, entry) => sum + entry.pointsAwarded, 0);
      const score = Math.round(Math.min(Math.max(awarded, 0), 100) * 10) / 10;
      updatedAnswers.set(grade.questionId, {
        score,
        feedbackJson: JSON.stringify({
          feedback: grade.feedback,
          criteria: grade.criteria.map((entry) => ({
            criterionIndex: entry.criterionIndex,
            awarded: entry.pointsAwarded,
            justification: entry.justification,
            // Located once, here, as ranges of the response the participant wrote.
            spans: locateEvidence(response, entry.evidence),
          })),
        }),
      });
    }
  }

  const result = buildResult({
    attemptId: input.attempt.id,
    questionSetId: input.set.id,
    takerUsername: input.attempt.takerUsername,
    paperName: input.set.paperName,
    materialKind: input.set.materialKind === "code" ? "code" : "pdf",
    contributions: input.set.contributions,
    order: input.order,
    questions: input.questions,
    answers: allAnswers.map((answer) => ({ ...answer, ...updatedAnswers.get(answer.questionId) })),
  });
  // Publish the report and its question marks together, after every block succeeds.
  db.transaction((tx) => {
    const current = tx.select().from(attempts).where(eq(attempts.id, input.attempt.id)).get();
    const answerIds = tx.select({ id: attemptAnswers.id }).from(attemptAnswers)
      .where(eq(attemptAnswers.attemptId, input.attempt.id)).all();
    const savedIds = new Set(allAnswers.map(({ id }) => id));
    if (!canCommit() || current?.status !== input.attempt.status ||
        current.gradingJson !== input.attempt.gradingJson ||
        current.completedAt !== input.attempt.completedAt ||
        answerIds.length !== savedIds.size || answerIds.some(({ id }) => !savedIds.has(id))) {
      throw new Error("The attempt changed while grading. Open the current attempt to continue.");
    }
    for (const [questionId, grade] of updatedAnswers) {
      tx.update(attemptAnswers).set(grade).where(and(
        eq(attemptAnswers.attemptId, input.attempt.id),
        eq(attemptAnswers.questionId, questionId),
      )).run();
    }
    tx.update(attempts).set({
      status: "graded",
      score: result.overallScore,
      gradingJson: JSON.stringify(result),
      completedAt: input.attempt.completedAt ?? new Date().toISOString(),
    }).where(eq(attempts.id, input.attempt.id)).run();
  }, { behavior: "immediate" });

  // A completed submission is the point at which there is new data worth losing, so it is also
  // the point to back up. Deliberately not awaited: the participant sees their result without
  // waiting on a file copy, and a backup that fails cannot fail the grading that earned it.
  backupInBackground("grading");

  return result;
}


/** Runs grading if needed, or returns the stored result when the attempt is already graded. */
export async function ensureGraded(
  attemptId: string,
  credential: string | (() => Promise<string>),
  { regrade = false, canCommit = () => true, folderRubric }: {
    regrade?: boolean; canCommit?: () => boolean; folderRubric?: FolderRubricSnapshot;
  } = {},
): Promise<AssessmentResult> {
  const quiz = await loadAttemptContext(attemptId);
  if (regrade && quiz.attempt.status !== "graded") throw new Error("Only graded attempts can be regraded.");
  if (!regrade && quiz.attempt.status === "graded" && quiz.attempt.gradingJson) {
    const result = JSON.parse(quiz.attempt.gradingJson) as AssessmentResult;
    return hydrateAssessmentResult(result, {
      takerUsername: quiz.attempt.takerUsername,
      contributions: quiz.set.contributions,
    });
  }
  if (quiz.set.folderId && !folderRubric) {
    const folder = ownedTestFolder(quiz.set.folderId, quiz.set.ownerUserId);
    folderRubric = {
      version: folder.rubricVersion, blocks: folder.setup.blocks, blockVersions: folder.setup.rubricVersions,
    };
  }
  if (folderRubric?.version) {
    quiz.questions = await applyFolderRubrics(
      folderRubric, quiz.set, quiz.attempt.questionRevision ?? quiz.set.questionRevision, quiz.questions, credential,
    );
  }
  return finalizeAttempt(quiz, credential, canCommit);
}
