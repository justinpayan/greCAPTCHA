import "server-only";

import { and, asc, eq, inArray } from "drizzle-orm";

import { db } from "@/db";
import {
  attemptAnswers,
  attemptFeedback,
  attemptQuestionFeedback,
  attempts,
  conferenceSubmissions,
  questionSetRevisions,
  questionSets,
  users,
} from "@/db/schema";
import { questionSetLabel } from "@/lib/catalog";
import { isWarmup, type StoredQuestion } from "@/lib/quiz";

/**
 * One row per question that was served, across every attempt.
 *
 * Deliberately the answer grain rather than the attempt grain: the per-family
 * discrimination index in §10 needs `block_name`, per-item score and per-item timing on the
 * same row, which an attempt-level summary cannot reconstruct. Attempt and set fields are
 * denormalized onto every row so the file stands alone with no joins.
 *
 * A row with an empty `submitted_at` is a question the participant reached but did not
 * answer, which is worth keeping — it shows where an attempt stopped.
 */
const COLUMNS = [
  "attempt_id",
  "creator_username",
  "taker_username",
  "question_set_id",
  "set_name",
  "paper_name",
  "contributions",
  "model_id",
  "api_key_payer",
  "material_uploader",
  "attempt_status",
  "attempt_score",
  "randomize",
  "attempt_created_at",
  "attempt_completed_at",
  "position",
  "question_id",
  "block_name",
  "question_type",
  "warmup",
  "started_at",
  "first_interaction_at",
  "first_interaction_ms",
  "submitted_at",
  "duration_ms",
  "score",
  // A skip scores 0 like a wrong answer, so without this column the two are indistinguishable
  // in the data — and declining a question is a different behaviour from getting it wrong.
  "skipped",
  // Distinct from `skipped`: the overall limit ran out before this question was answered.
  "timed_out",
  "response",
  "correct_answer",
  "correct",
  "grader_feedback",
  "examinee_feedback",
  "examinee_feedback_submitted_at",
  "proctoring_disqualification",
  "examinee_general_feedback",
  // Appended rather than placed by `paper_name`, so analyses that read columns by position keep
  // working on exports made before codebases were supported.
  "material_kind",
  "source_location",
] as const;

/** Where a question draws on: its PDF page, or its file and lines in a codebase. */
function sourceLocationLabel(question: StoredQuestion | undefined): string {
  if (question?.sourceLocation) {
    const { path, startLine, endLine } = question.sourceLocation;
    return startLine === endLine ? `${path}:${startLine}` : `${path}:${startLine}-${endLine}`;
  }
  return question?.sourcePage ? `page ${question.sourcePage}` : "";
}

/** RFC 4180 quoting: a field is quoted when it holds a quote, comma, or newline. */
function csvField(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = typeof value === "boolean" ? (value ? "true" : "false") : String(value);
  return /["\n\r,]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Resolves what the participant submitted, and the key, into readable text.
 *
 * A skipped question has no answer JSON. Its key is still reported — that is a property of the
 * item, not of the answer — but `response` has to read as genuinely empty rather than as a set
 * of empty blank selections, which would look like an answer that was given.
 */
function describeAnswer(question: StoredQuestion | undefined, answerJson: string | null) {
  if (!question) return { response: "", correctAnswer: "", correct: "" };
  const answered = Boolean(answerJson);

  if (question.type === "free_response") {
    const parsed = parseJson<{ response?: string }>(answerJson, {});
    return { response: parsed.response ?? "", correctAnswer: "", correct: "" };
  }

  if (question.type === "multiple_choice") {
    const parsed = parseJson<{ optionId?: string }>(answerJson, {});
    const chosen = question.options.find((option) => option.id === parsed.optionId);
    const key = question.options.find((option) => option.id === question.correctOptionId);
    return {
      response: chosen?.label ?? "",
      correctAnswer: key?.label ?? "",
      correct: parsed.optionId ? String(parsed.optionId === question.correctOptionId) : "",
    };
  }

  const parsed = parseJson<{ selections?: Record<string, string | null> }>(answerJson, {});
  const labelFor = (choiceId: string | null | undefined) =>
    question.choices.find((choice) => choice.id === choiceId)?.label ?? "";
  const chosen = answered
    ? question.blanks
        .map((blank) => `${blank.id}=${labelFor(parsed.selections?.[blank.id])}`)
        .join("; ")
    : "";
  const key = question.blanks.map((blank) => `${blank.id}=${blank.answer}`).join("; ");
  return { response: chosen, correctAnswer: key, correct: "" };
}

/**
 * `questionSetIds`, when given, limits the export to those sets (still only the owner's own);
 * leave it out to export every attempt.
 */
export async function buildAnswerCsv(
  ownerUserId: string,
  questionSetIds?: string[],
): Promise<string> {
  const rows = await db
    .select({
      answer: attemptAnswers,
      attempt: attempts,
      set: questionSets,
      archivedQuestions: questionSetRevisions.questionsJson,
      creatorUsername: users.username,
      examineeFeedbackSubmission: attemptFeedback,
      examineeQuestionFeedback: attemptQuestionFeedback,
      disqualification: conferenceSubmissions.disqualification,
    })
    .from(attemptAnswers)
    .innerJoin(attempts, eq(attempts.id, attemptAnswers.attemptId))
    .innerJoin(questionSets, eq(questionSets.id, attempts.questionSetId))
    .leftJoin(questionSetRevisions, and(
      eq(questionSetRevisions.questionSetId, attempts.questionSetId),
      eq(questionSetRevisions.revision, attempts.questionRevision),
    ))
    .innerJoin(users, eq(users.id, questionSets.ownerUserId))
    .leftJoin(attemptFeedback, eq(attemptFeedback.attemptId, attempts.id))
    .leftJoin(conferenceSubmissions, eq(conferenceSubmissions.attemptId, attempts.id))
    .leftJoin(
      attemptQuestionFeedback,
      and(
        eq(attemptQuestionFeedback.attemptId, attempts.id),
        eq(attemptQuestionFeedback.questionId, attemptAnswers.questionId),
      ),
    )
    .where(
      questionSetIds
        ? and(
            eq(questionSets.ownerUserId, ownerUserId),
            inArray(questionSets.id, questionSetIds.length ? questionSetIds : [""]),
          )
        : eq(questionSets.ownerUserId, ownerUserId),
    )
    .orderBy(asc(attempts.createdAt), asc(attemptAnswers.startedAt));

  // Question sets are parsed once each; a set with 50 questions is shared by every attempt.
  const questionCache = new Map<string, Map<string, StoredQuestion>>();
  const orderCache = new Map<string, string[]>();

  const lines: string[] = [COLUMNS.join(",")];

  for (const {
    answer,
    attempt,
    set,
    archivedQuestions,
    creatorUsername,
    examineeFeedbackSubmission,
    examineeQuestionFeedback,
    disqualification,
  } of rows) {
    const questionCacheKey = `${set.id}:${attempt.questionRevision ?? set.questionRevision}`;
    if (!questionCache.has(questionCacheKey)) {
      const parsed = parseJson<StoredQuestion[]>(archivedQuestions ?? set.questionsJson, []);
      questionCache.set(questionCacheKey, new Map(parsed.map((q) => [q.id, q])));
    }
    if (!orderCache.has(attempt.id)) {
      orderCache.set(attempt.id, parseJson<string[]>(attempt.questionOrderJson, []));
    }
    const question = questionCache.get(questionCacheKey)?.get(answer.questionId);
    const position = (orderCache.get(attempt.id) ?? []).indexOf(answer.questionId) + 1;
    const described = describeAnswer(question, answer.answerJson);
    const feedback = parseJson<{ feedback?: string }>(answer.feedbackJson, {}).feedback ?? "";

    lines.push(
      [
        attempt.id,
        creatorUsername,
        attempt.takerUsername ?? "",
        set.id,
        questionSetLabel(set.name, set.paperName),
        set.paperName,
        set.contributions,
        set.modelId,
        set.apiKeyPayer,
        set.materialUploader,
        attempt.status,
        attempt.score,
        attempt.randomize,
        attempt.createdAt,
        attempt.completedAt,
        position || "",
        answer.questionId,
        answer.blockName,
        answer.questionType,
        question ? isWarmup(question) : "",
        attempt.imported ? null : answer.startedAt,
        answer.firstInteractionAt,
        answer.firstInteractionMs,
        attempt.imported ? null : answer.submittedAt,
        answer.durationMs,
        answer.score,
        answer.skipped,
        answer.timedOut,
        described.response,
        described.correctAnswer,
        described.correct,
        feedback,
        examineeQuestionFeedback?.comment ?? "",
        examineeFeedbackSubmission?.submittedAt ?? "",
        disqualification,
        examineeFeedbackSubmission?.generalComment,
        set.materialKind,
        sourceLocationLabel(question),
      ]
        .map(csvField)
        .join(","),
    );
  }

  return `${lines.join("\r\n")}\r\n`;
}
