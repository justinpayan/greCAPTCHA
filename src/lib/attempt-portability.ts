import "server-only";

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, count, eq } from "drizzle-orm";

import { db } from "@/db";
import { attemptAnswers, attempts, folderQuestionRubrics, questionSetRevisions, questionSets } from "@/db/schema";
import { ATTEMPT_FORMAT, type AttemptDocument, type AttemptEntry } from "@/lib/attempt-document";
import { finalizeDraft } from "@/lib/attempt-submit";
import { buildResult } from "@/lib/attempts";
import { backupInBackground } from "@/lib/backup";
import { draftHasAnswer, fixedLevelPoints, parseDraft, questionBlockName, withoutGeneratedFixedRubricAdditions,
  type AssessmentResult, type Rubric, type StoredQuestion } from "@/lib/quiz";

export function ownedImportSet(questionSetId: string, ownerUserId: string) {
  const set = db.select().from(questionSets)
    .where(and(eq(questionSets.id, questionSetId), eq(questionSets.ownerUserId, ownerUserId))).get();
  if (!set) throw new Error("Question set not found.");
  return set;
}

export function ownedPortableAttempt(attemptId: string, ownerUserId: string) {
  const row = db.select({ attempt: attempts, set: questionSets, archived: questionSetRevisions.questionsJson }).from(attempts)
    .innerJoin(questionSets, eq(attempts.questionSetId, questionSets.id))
    .leftJoin(questionSetRevisions, and(
      eq(questionSetRevisions.questionSetId, attempts.questionSetId),
      eq(questionSetRevisions.revision, attempts.questionRevision),
    ))
    .where(and(eq(attempts.id, attemptId), eq(questionSets.ownerUserId, ownerUserId))).get();
  if (!row) throw new Error("Attempt not found.");
  return row;
}

function validateAnswer(entry: AttemptEntry, question: StoredQuestion, fail: (message: string) => never) {
  const answer = entry.answer;
  if (!answer) {
    if (entry.disposition === "answered") fail("An answered question needs an answer.");
    return;
  }
  if (entry.disposition !== "answered" || !draftHasAnswer(answer)) {
    fail("Use an answered disposition with a response, or use null for an unanswered item.");
  }
  if (question.type !== answer.type) fail("The answer type does not match the question.");
  if (question.type === "multiple_choice" && answer.type === "multiple_choice" &&
      !question.options.some(({ id }) => id === answer.optionId)) {
    fail("The selected option does not belong to this question.");
  }
  if (question.type === "fill_blank" && answer.type === "fill_blank") {
    const blanks = new Set(question.blanks.map(({ id }) => id));
    const choices = new Set(question.choices.map(({ id }) => id));
    for (const [blank, choice] of Object.entries(answer.selections)) {
      if (!blanks.has(blank) || (choice !== null && !choices.has(choice))) {
        fail("A blank ID or selected choice does not belong to this question.");
      }
    }
  }
}

function gradeValues(
  entry: AttemptEntry,
  question: StoredQuestion,
  status: AttemptDocument["status"],
  fail: (message: string) => never,
) {
  const normal = finalizeDraft(
    question,
    entry.answer ? JSON.stringify(entry.answer) : null,
    entry.disposition === "timed_out" ? "timeout" : "manual",
  );
  const { grade } = entry;
  if (status === "ungraded") {
    if (grade) fail("An ungraded document cannot include a grade.");
    return normal;
  }
  if (!grade) return fail("A graded document needs a score for every question.");
  if (question.type !== "free_response" || normal.answerJson === null) {
    if (normal.score === null || Math.abs(normal.score - grade.score) > 1e-8 || grade.criteria !== undefined ||
        (question.type !== "free_response" && grade.feedback !== undefined)) {
      fail("The grade does not match the answer and scoring rules.");
    }
    if (question.type === "free_response" && grade.feedback !== undefined) {
      return { ...normal, feedbackJson: JSON.stringify({ feedback: grade.feedback }) };
    }
    return normal;
  }

  if (grade.criteria !== undefined) {
    const response = entry.answer?.type === "free_response" ? entry.answer.response : "";
    const indices = new Set<number>();
    let total = 0;
    for (const mark of grade.criteria) {
      const criterion = question.rubric.criteria[mark.criterionIndex];
      if (!criterion || indices.has(mark.criterionIndex) || mark.awarded > criterion.points) {
        fail("A criterion mark is out of range or appears more than once.");
      }
      const allowed = criterion.allowedPoints ?? (question.rubric.fixed ? fixedLevelPoints(criterion.points) : null);
      if (allowed?.length && !allowed.includes(mark.awarded)) fail("A criterion mark does not match a rubric level.");
      if (mark.spans.some(({ start, end }) => end <= start || end > response.length)) {
        fail("An evidence span is outside the response.");
      }
      indices.add(mark.criterionIndex);
      total += mark.awarded;
    }
    if (indices.size !== question.rubric.criteria.length || Math.round(total * 10) / 10 !== grade.score) {
      fail("Criterion marks must cover the rubric and add up to the score.");
    }
  }
  return {
    ...normal,
    score: grade.score,
    feedbackJson: JSON.stringify({ feedback: grade.feedback, criteria: grade.criteria }),
  };
}

export function savePortableAttempt(
  set: typeof questionSets.$inferSelect,
  document: AttemptDocument,
  attemptId: string = randomUUID(),
) {
  const questions = JSON.parse(set.questionsJson) as StoredQuestion[];
  const applied = new Map<string, StoredQuestion>();
  const byId = new Map(questions.map((question) => [question.id, question]));
  const order: string[] = [];
  const seen = new Set<string>();
  const now = new Date().toISOString();
  const rows: Array<typeof attemptAnswers.$inferSelect> = document.answers.map((entry, index) => {
    const fail = (message: string): never => { throw new Error(`Answer ${index + 1}. ${message}`); };
    let question = byId.get(entry.questionId);
    if (!question) return fail("The question ID does not belong to the target test.");
    if (seen.has(question.id)) fail("The question ID appears more than once.");
    seen.add(question.id);
    order.push(question.id);
    validateAnswer(entry, question, fail);
    if (entry.grade?.folderRubricVersion) {
      if (question.type !== "free_response" || !set.folderId) return fail("The folder rubric does not belong to this test.");
      const configured = db.select().from(folderQuestionRubrics).where(and(
        eq(folderQuestionRubrics.questionSetId, set.id), eq(folderQuestionRubrics.questionId, question.id),
        eq(folderQuestionRubrics.revision, set.questionRevision),
        eq(folderQuestionRubrics.rubricVersion, entry.grade.folderRubricVersion),
      )).get();
      if (!configured) return fail("The folder rubric version for this grade is unavailable.");
      question = { ...question, rubric: JSON.parse(configured.rubricJson) as Rubric };
      applied.set(question.id, question);
    }
    return {
      id: randomUUID(),
      attemptId,
      questionId: question.id,
      questionType: question.type,
      blockName: questionBlockName(question),
      startedAt: now,
      submittedAt: now,
      durationMs: entry.durationMs ?? null,
      firstInteractionAt: entry.firstInteractionAt ?? null,
      firstInteractionMs: entry.firstInteractionMs ?? null,
      ...gradeValues(entry, question, document.status, fail),
    };
  });
  if (seen.size !== questions.length) throw new Error("Include exactly one answer entry for every question on the target test.");

  const label = document.participantLabel || null;
  const inserted = db.transaction((tx) => {
    const existing = tx.select({ setId: attempts.questionSetId }).from(attempts).where(eq(attempts.id, attemptId)).get();
    if (existing?.setId === set.id) return false;
    if (ownedImportSet(set.id, set.ownerUserId).questionRevision !== set.questionRevision) {
      throw new Error("The test changed during import. Start the import again.");
    }
    const limit = Math.max(1, Number(process.env.MAX_ATTEMPTS_PER_ACCOUNT ?? "500"));
    const saved = tx.select({ total: count() }).from(attempts)
      .innerJoin(questionSets, eq(attempts.questionSetId, questionSets.id))
      .where(eq(questionSets.ownerUserId, set.ownerUserId)).get();
    if ((saved?.total ?? 0) >= limit) throw new Error(`Your account has reached its limit of ${limit} attempts.`);

    const result = document.status === "graded" ? buildResult({
      attemptId, questions: questions.map((question) => applied.get(question.id) ?? question),
      order, answers: rows, questionSetId: set.id,
      takerUsername: label, paperName: set.paperName, contributions: set.contributions,
      materialKind: set.materialKind === "code" ? "code" : "pdf",
    }) : null;
    tx.insert(attempts).values({
      id: attemptId,
      questionSetId: set.id,
      linkEnabled: false,
      imported: true,
      takerUsername: label,
      overallTimeLimitSeconds: set.overallTimeLimitSeconds,
      questionOrderJson: JSON.stringify(order),
      questionRevision: set.questionRevision,
      currentIndex: order.length - 1,
      status: result ? "graded" : "submitted",
      score: result?.overallScore,
      gradingJson: result ? JSON.stringify(result) : null,
      createdAt: now,
      completedAt: now,
    }).run();
    // One statement per answer avoids exceeding SQLite's bound variable limit.
    for (const row of rows) tx.insert(attemptAnswers).values(row).run();
    return true;
  }, { behavior: "immediate" });
  if (inserted) backupInBackground("assessment-submitted");
  return { attemptId };
}

export function exportPortableAttempt(attemptId: string, ownerUserId: string): AttemptDocument {
  const { attempt, set, archived } = ownedPortableAttempt(attemptId, ownerUserId);
  if (!archived && attempt.questionRevision !== null && attempt.questionRevision !== set.questionRevision) {
    throw new Error("The saved questions for this attempt are unavailable.");
  }
  const questions = JSON.parse(archived ?? set.questionsJson) as StoredQuestion[];
  const byId = new Map(questions.map((question) => [question.id, question]));
  const rows = db.select().from(attemptAnswers).where(eq(attemptAnswers.attemptId, attemptId)).all();
  const answers = new Map(rows.map((row) => [row.questionId, row]));
  const order = JSON.parse(attempt.questionOrderJson) as string[];
  const graded = attempt.status === "graded";
  const appliedRubrics = new Map<string, Rubric>();
  if (graded && set.folderId && attempt.gradingJson) {
    const result = JSON.parse(attempt.gradingJson) as AssessmentResult;
    for (const review of result.questions) {
      if (review.type === "free_response") appliedRubrics.set(review.questionId, review.rubric);
    }
  }
  return {
    format: ATTEMPT_FORMAT,
    version: 1,
    status: graded ? "graded" : "ungraded",
    ...(attempt.takerUsername ? { participantLabel: attempt.takerUsername } : {}),
    answers: order.map((questionId): AttemptEntry => {
      const question = byId.get(questionId);
      if (!question) throw new Error("The attempt references a missing question.");
      const row = answers.get(questionId);
      const draft = parseDraft(question, row?.answerJson ?? null);
      const answer = draftHasAnswer(draft) ? draft : null;
      const entry: AttemptEntry = {
        questionId,
        answer,
        disposition: row?.timedOut ? "timed_out" : row?.skipped ? "skipped" : answer ? "answered" : "unanswered",
        ...(row?.durationMs != null ? { durationMs: row.durationMs } : {}),
        ...(row?.firstInteractionMs != null ? { firstInteractionMs: row.firstInteractionMs } : {}),
        ...(row?.firstInteractionAt ? { firstInteractionAt: row.firstInteractionAt } : {}),
      };
      if (graded) {
        if (row?.score == null) throw new Error("Attempt grading is incomplete.");
        entry.grade = { score: row.score };
        if (question.type === "free_response" && row.feedbackJson) {
          const stored = JSON.parse(row.feedbackJson) as Omit<NonNullable<AttemptEntry["grade"]>, "score">;
          entry.grade.feedback = stored.feedback;
          entry.grade.criteria = stored.criteria?.length
            ? stored.criteria.map((mark) => ({ ...mark, spans: mark.spans ?? [] }))
            : undefined;
        }
        if (question.type === "free_response") {
          const rubric = appliedRubrics.get(question.id);
          if (rubric && !isDeepStrictEqual(withoutGeneratedFixedRubricAdditions(question.rubric), rubric)) {
            const versions = db.select().from(folderQuestionRubrics).where(and(
              eq(folderQuestionRubrics.questionSetId, set.id), eq(folderQuestionRubrics.questionId, question.id),
              eq(folderQuestionRubrics.revision, attempt.questionRevision ?? set.questionRevision),
            )).all();
            const version = versions.find(({ rubricJson }) => isDeepStrictEqual(JSON.parse(rubricJson), rubric));
            if (version) entry.grade.folderRubricVersion = version.rubricVersion;
          }
        }
      }
      return entry;
    }),
  };
}
