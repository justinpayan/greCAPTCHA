import "server-only";
import { randomUUID } from "node:crypto";
import { and, count, desc, eq, isNull } from "drizzle-orm";

import { db } from "@/db";
import { AssessmentNotAllowedError, isUsernameAllowed, readStoredAllowlist } from "@/lib/allowlist";
import { questionSetTestLabel } from "@/lib/catalog";
import { proctoredAttempt } from "@/lib/seb";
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
import {
  isWarmup,
  draftHasAnswer,
  parseDraft,
  questionBlockName,
  orderQuestions,
  toPublicQuestion,
  withoutGeneratedFixedRubricAdditions,
  type AssessmentResult,
  type AttemptIntro,
  type AttemptOutline,
  type AttemptOutlineItem,
  type AttemptView,
  type CriterionGrade,
  type FillReview,
  type MaterialKind,
  type QuestionReview,
  type QuestionTiming,
  type Rubric,
  type StoredQuestion,
} from "@/lib/quiz";

/**
 * Creates an attempt without serving anything.
 *
 * Returns only the ID on purpose. Serving the first question here would stamp its
 * `startedAt`, and since attempts are created ahead of a session — sometimes days ahead —
 * that clock would run for the whole waiting period and record a duration measured in days
 * for question one. The first question is stamped when it is actually served instead.
 *
 * The link starts closed, so an ID that reaches a participant early cannot be used.
 * Reusable assessment links create an open attempt already assigned to the signed-in taker.
 */
export async function createAttempt(input: {
  questionSetId: string;
  ownerUserId?: string;
  taker?: { id: string; username: string };
}): Promise<{ attemptId: string }> {
  return db.transaction(() => insertAttempt(input), { behavior: "immediate" });
}

function insertAttempt(input: Parameters<typeof createAttempt>[0]) {
  if (input.ownerUserId) {
    const limit = Math.max(1, Number(process.env.MAX_ATTEMPTS_PER_ACCOUNT ?? "500"));
    const existing = db
      .select({ total: count() })
      .from(attempts)
      .innerJoin(questionSets, eq(questionSets.id, attempts.questionSetId))
      .where(eq(questionSets.ownerUserId, input.ownerUserId))
      .get();
    if ((existing?.total ?? 0) >= limit) {
      throw new Error(`Your account has reached its limit of ${limit} attempts.`);
    }
  }
  const set = db
    .select()
    .from(questionSets)
    .where(
      input.ownerUserId
        ? and(
            eq(questionSets.id, input.questionSetId),
            eq(questionSets.ownerUserId, input.ownerUserId),
          )
        : eq(questionSets.id, input.questionSetId),
    )
    .get();
  if (!set) throw new Error("Question set not found.");

  const questions = JSON.parse(set.questionsJson) as StoredQuestion[];
  const order = (set.questionRevision === 0 ? orderQuestions(questions) : questions)
    .map((question) => question.id);
  const id = randomUUID();

  db.insert(attempts).values({
    id,
    questionSetId: input.questionSetId,
    overallTimeLimitSeconds: set.overallTimeLimitSeconds,
    randomize: false,
    linkEnabled: Boolean(input.taker),
    takerUserId: input.taker?.id ?? null,
    takerUsername: input.taker?.username ?? null,
    questionOrderJson: JSON.stringify(order),
    currentIndex: 0,
    status: "active",
    createdAt: new Date().toISOString(),
  }).run();
  return { attemptId: id };
}

/** Creates or returns the reusable capability URL for an owned question set. */
export async function createQuestionSetShareLink(questionSetId: string, ownerUserId: string) {
  const set = await db
    .select({ shareToken: questionSets.shareToken })
    .from(questionSets)
    .where(
      and(
        eq(questionSets.id, questionSetId),
        eq(questionSets.ownerUserId, ownerUserId),
      ),
    )
    .get();
  if (!set) throw new Error("Question set not found.");
  const shareToken = set.shareToken ?? randomUUID();
  if (!set.shareToken) {
    await db
      .update(questionSets)
      .set({ shareToken })
      .where(and(eq(questionSets.id, questionSetId), isNull(questionSets.shareToken)))
      .run();
    const winner = await db
      .select({ shareToken: questionSets.shareToken })
      .from(questionSets)
      .where(eq(questionSets.id, questionSetId))
      .get();
    if (!winner?.shareToken) throw new Error("Unable to create the assessment link.");
    return { participantPath: `/take/${winner.shareToken}` };
  }
  return { participantPath: `/take/${shareToken}` };
}

const takerAttemptCreations = new Map<string, Promise<{ attemptId: string }>>();

/** Gives each signed-in account one independent attempt reached through a reusable set link. */
export function getOrCreateTakerAttempt(
  shareToken: string,
  taker: { id: string; username: string },
) {
  const key = `${shareToken}\0${taker.id}`;
  const active = takerAttemptCreations.get(key);
  if (active) return active;
  const creation = createTakerAttemptIfNeeded(shareToken, taker).finally(() => {
    takerAttemptCreations.delete(key);
  });
  takerAttemptCreations.set(key, creation);
  return creation;
}

async function createTakerAttemptIfNeeded(
  shareToken: string,
  taker: { id: string; username: string },
) {
  const set = await db
    .select()
    .from(questionSets)
    .where(eq(questionSets.shareToken, shareToken))
    .get();
  if (!set) throw new Error("Assessment link not found.");
  const existing = await db
    .select({ attemptId: attempts.id })
    .from(attempts)
    .where(
      and(
        eq(attempts.questionSetId, set.id),
        eq(attempts.takerUserId, taker.id),
      ),
    )
    .orderBy(desc(attempts.createdAt))
    .get();
  if (existing) return existing;
  if (
    set.ownerUserId !== taker.id &&
    !isUsernameAllowed(taker.username, readStoredAllowlist(set.takerAllowlistJson))
  ) {
    throw new AssessmentNotAllowedError(taker.username);
  }

  const input = { questionSetId: set.id, ownerUserId: set.ownerUserId, taker };
  if (!set.requireSeb) return createAttempt(input);
  // A proctored set gives each taker the same SEB record an invitation would: the launch,
  // session, setup timer and check-ins all live on the conference submission row. There is
  // no invitation behind it, so it has no template; the set is already generated.
  return db.transaction(() => {
    const created = insertAttempt(input);
    const now = new Date().toISOString();
    db.insert(conferenceSubmissions).values({
      id: randomUUID(),
      templateId: null,
      administratorUserId: set.ownerUserId,
      takerUserId: taker.id,
      questionSetId: set.id,
      attemptId: created.attemptId,
      paperName: set.paperName,
      contributions: set.contributions,
      requireSeb: true,
      apiKeyPayer: set.apiKeyPayer,
      createdAt: now,
      updatedAt: now,
    }).run();
    return created;
  }, { behavior: "immediate" });
}

export async function requireAttemptOwner(attemptId: string, ownerUserId: string) {
  const row = await db
    .select({
      id: attempts.id,
      status: attempts.status,
      takerUserId: attempts.takerUserId,
      ownerUsername: users.username,
      takerUsername: attempts.takerUsername,
      imported: attempts.imported,
    })
    .from(attempts)
    .innerJoin(questionSets, eq(questionSets.id, attempts.questionSetId))
    .innerJoin(users, eq(users.id, questionSets.ownerUserId))
    .where(and(eq(attempts.id, attemptId), eq(questionSets.ownerUserId, ownerUserId)))
    .get();
  if (!row) throw new Error("Attempt not found.");
  // Attempts completed by their owner before taker tracking was introduced have no recorded
  // taker. Opening their researcher summary is enough to backfill the only identifiable account.
  if (row.status === "graded" && !row.imported && !row.takerUserId && !row.takerUsername) {
    await db
      .update(attempts)
      .set({ takerUserId: ownerUserId, takerUsername: row.ownerUsername })
      .where(and(eq(attempts.id, attemptId), isNull(attempts.takerUserId)))
      .run();
  }
}

/**
 * Time spent against an attempt's overall budget.
 *
 * A sum of per-question durations rather than wall-clock from the first question: a session that
 * was paused by disabling its link, a reload, or a closed laptop then costs nothing. The question
 * currently open contributes the time it has been open so far, so the figure ticks live.
 */
export function attemptElapsedMs(
  answers: Array<{ durationMs: number | null }>,
  activeQuestionStartedAt: string | null,
): number {
  const recorded = answers.reduce((total, answer) => total + (answer.durationMs ?? 0), 0);
  return (
    recorded +
    (activeQuestionStartedAt
      ? Math.max(0, Date.now() - new Date(activeQuestionStartedAt).getTime())
      : 0)
  );
}

export async function getAttemptState(attemptId: string) {
  return db.transaction(() => serveAttempt(attemptId), { behavior: "immediate" });
}

function serveAttempt(attemptId: string): { attempt?: AttemptView; result?: AssessmentResult; pendingEvaluation?: boolean } {
  const { attempt, set, order, questionById } = loadAttemptContextLoose(attemptId);

  if (attempt.status === "graded" && attempt.gradingJson) {
    const result = JSON.parse(attempt.gradingJson) as AssessmentResult;
    return {
      result: hydrateAssessmentResult(result, {
        takerUsername: attempt.takerUsername,
        contributions: set.contributions,
      }),
    };
  }
  if (attempt.status === "submitted") return { pendingEvaluation: true };

  const questionId = order[attempt.currentIndex];
  const question = questionById.get(questionId);
  if (!question) throw new Error("The attempt references a missing question.");

  const servedAt = new Date().toISOString();
  // The first serve stamps the question's first visit.
  db
    .insert(attemptAnswers)
    .values({
      id: randomUUID(),
      attemptId,
      questionId,
      questionType: question.type,
      blockName: questionBlockName(question),
      startedAt: servedAt,
    })
    .onConflictDoNothing()
    .run();

  const activeQuestionStartedAt = attempt.activeQuestionStartedAt ?? servedAt;
  const examStartedAt = proctoredAttempt(attemptId)?.examStartedAt;
  if (!attempt.activeQuestionStartedAt || attempt.questionRevision === null) {
    db
      .update(attempts)
      .set({ activeQuestionStartedAt, questionRevision: attempt.questionRevision ?? set.questionRevision })
      .where(eq(attempts.id, attemptId))
      .run();
  }

  const answerRow = getCurrentAnswer(attemptId, questionId);
  const allAnswers = db
    .select({
      durationMs: attemptAnswers.durationMs,
      questionId: attemptAnswers.questionId,
      answerJson: attemptAnswers.answerJson,
    })
    .from(attemptAnswers)
    .where(eq(attemptAnswers.attemptId, attemptId)).all();

  const answerByQuestion = new Map(allAnswers.map((answer) => [answer.questionId, answer]));
  const draft = parseDraft(question, answerRow?.answerJson ?? null);
  return {
    attempt: {
      attemptId,
      questionSetId: set.id,
      paperName: set.paperName,
      materialKind: set.materialKind === "code" ? "code" : "pdf",
      paperTitle: set.paperTitle ?? null,
      currentIndex: attempt.currentIndex,
      totalQuestions: order.length,
      question: toPublicQuestion(question),
      draft,
      questionProgress: order.map((orderedQuestionId, index) => {
        const orderedQuestion = questionById.get(orderedQuestionId);
        const saved = answerByQuestion.get(orderedQuestionId);
        return {
          position: index + 1,
          answered: Boolean(
            orderedQuestion &&
              draftHasAnswer(parseDraft(orderedQuestion, saved?.answerJson ?? null)),
          ),
        };
      }),
      firstInteractionRecorded: Boolean(answerRow?.firstInteractionAt),
      overallTimeLimitSeconds: attempt.overallTimeLimitSeconds,
      overallElapsedMs: examStartedAt == null
        ? attemptElapsedMs(allAnswers, activeQuestionStartedAt)
        : Math.max(0, Date.now() - examStartedAt),
    },
  };
}

/** Pause the current question and serve another question from the fixed attempt order. */
export async function navigateAttempt(attemptId: string, targetIndex: number) {
  return db.transaction((tx) => {
    const { attempt, order } = loadAttemptContext(attemptId);
    if (attempt.status !== "active") throw new Error("This attempt is already complete.");
    if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= order.length) {
      throw new Error("Question position is out of range.");
    }
    if (targetIndex === attempt.currentIndex) return serveAttempt(attemptId);
    const now = new Date();
    const current = tx.select().from(attemptAnswers).where(and(
      eq(attemptAnswers.attemptId, attemptId),
      eq(attemptAnswers.questionId, order[attempt.currentIndex]),
    )).get();
    if (current && attempt.activeQuestionStartedAt) {
      const visitMs = Math.max(0, now.getTime() - Date.parse(attempt.activeQuestionStartedAt));
      tx.update(attemptAnswers).set({ durationMs: (current.durationMs ?? 0) + visitMs })
        .where(eq(attemptAnswers.id, current.id)).run();
    }
    tx.update(attempts).set({ currentIndex: targetIndex, activeQuestionStartedAt: now.toISOString() })
      .where(eq(attempts.id, attemptId)).run();
    return serveAttempt(attemptId);
  }, { behavior: "immediate" });
}

/**
 * Facts for the landing page that precedes a question set.
 *
 * Reads only. Unlike `getAttemptState` it serves nothing and stamps no `startedAt`, so a
 * participant can sit on the landing page for as long as they like without starting the attempt.
 */
export async function getAttemptIntro(attemptId: string): Promise<AttemptIntro> {
  const quiz = await loadAttemptContextLoose(attemptId);
  const served = await db
    .select({
      startedAt: attemptAnswers.startedAt,
      submittedAt: attemptAnswers.submittedAt,
      durationMs: attemptAnswers.durationMs,
    })
    .from(attemptAnswers)
    .where(eq(attemptAnswers.attemptId, attemptId));

  return {
    attemptId,
    totalQuestions: quiz.order.length,
    administratorEmail: administratorEmailForSet(quiz.set.id),
    overallTimeLimitSeconds: quiz.attempt.overallTimeLimitSeconds,
    started: served.length > 0,
    status: quiz.attempt.status,
  };
}

/** Attempt plus its question set, without requiring a servable current question. */
function loadAttemptContextLoose(attemptId: string) {
  const row = db.select({ attempt: attempts, set: questionSets, archived: questionSetRevisions.questionsJson })
    .from(attempts)
    .innerJoin(questionSets, eq(questionSets.id, attempts.questionSetId))
    .leftJoin(questionSetRevisions, and(
      eq(questionSetRevisions.questionSetId, attempts.questionSetId),
      eq(questionSetRevisions.revision, attempts.questionRevision),
    ))
    .where(eq(attempts.id, attemptId)).get();
  if (!row) throw new Error("Attempt not found.");
  const { attempt, set, archived } = row;
  if (!archived && attempt.questionRevision !== null && attempt.questionRevision !== set.questionRevision) {
    throw new Error("The saved questions for this attempt are unavailable.");
  }
  const questions = JSON.parse(archived ?? set.questionsJson) as StoredQuestion[];
  const order = JSON.parse(attempt.questionOrderJson) as string[];
  const questionById = new Map(questions.map((question) => [question.id, question]));
  return { attempt, set, questions, order, questionById };
}

export function loadAttemptContext(attemptId: string) {
  const context = loadAttemptContextLoose(attemptId);
  const currentQuestion = context.questionById.get(
    context.order[context.attempt.currentIndex],
  );
  if (!currentQuestion) throw new Error("The attempt references a missing question.");
  return { ...context, currentQuestion };
}

/**
 * Builds the researcher-facing plan of an attempt: what each question is, in what order,
 * and which are already answered. Includes card names and generated descriptions, so this
 * must not be surfaced to the person taking the assessment.
 */
export async function getAttemptOutline(attemptId: string): Promise<AttemptOutline> {
  const quiz = await loadAttemptContextLoose(attemptId);
  const answers = await db
    .select()
    .from(attemptAnswers)
    .where(eq(attemptAnswers.attemptId, attemptId));
  const feedback = await db
    .select({
      submittedAt: attemptFeedback.submittedAt,
      generalComment: attemptFeedback.generalComment,
    })
    .from(attemptFeedback)
    .where(eq(attemptFeedback.attemptId, attemptId))
    .get();
  const feedbackComments = feedback
    ? await db
        .select({
          questionId: attemptQuestionFeedback.questionId,
          comment: attemptQuestionFeedback.comment,
        })
        .from(attemptQuestionFeedback)
        .where(eq(attemptQuestionFeedback.attemptId, attemptId))
    : [];
  const answeredIds = new Set(
    answers.filter((answer) => answer.submittedAt && (!quiz.attempt.imported || answer.answerJson))
      .map((answer) => answer.questionId),
  );

  const items = quiz.order.map((questionId, index): AttemptOutlineItem => {
    const question = quiz.questionById.get(questionId);
    if (!question) throw new Error("The attempt references a missing question.");
    return {
      position: index + 1,
      questionId,
      type: question.type,
      blockName: questionBlockName(question),
      description: question.description?.trim() ?? "",
      warmup: isWarmup(question),
      answered: answeredIds.has(questionId),
    };
  });

  const answeredCount = items.filter((item) => item.answered).length;
  const graded = quiz.attempt.status === "graded" && Boolean(quiz.attempt.gradingJson);
  return {
    attemptId,
    questionSetId: quiz.set.id,
    takerUsername: quiz.attempt.takerUsername,
    imported: quiz.attempt.imported,
    setLabel: await questionSetTestLabel(quiz.set.id),
    paperName: quiz.set.paperName,
    contributions: quiz.set.contributions,
    modelId: quiz.set.modelId,
    apiKeyPayer: quiz.set.apiKeyPayer === "taker" ? "taker" : "creator",
    materialUploader: quiz.set.materialUploader === "taker" ? "taker" : "creator",
    status: quiz.attempt.status,
    disqualification: proctoredAttempt(attemptId)?.disqualification,
    generalFeedback: feedback?.generalComment,
    linkEnabled: quiz.attempt.linkEnabled,
    totalQuestions: items.length,
    answeredCount,
    scoredQuestionCount: items.filter((item) => !item.warmup).length,
    graded,
    gradable: !graded && (quiz.attempt.imported
      ? quiz.attempt.status === "submitted"
      : answeredCount === items.length && items.length > 0),
    participantBaseUrl: (process.env.PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, ""),
    examineeFeedback: feedback
      ? {
          commentsByQuestionId: Object.fromEntries(
            feedbackComments.map((item) => [item.questionId, item.comment]),
          ),
          submittedAt: feedback.submittedAt,
        }
      : null,
    items,
  };
}

export function getCurrentAnswer(attemptId: string, questionId: string) {
  return db
    .select()
    .from(attemptAnswers)
    .where(
      and(
        eq(attemptAnswers.attemptId, attemptId),
        eq(attemptAnswers.questionId, questionId),
      ),
    )
    .get();
}

/** A free response's stored grading: overall feedback, and marks per criterion when graded. */
type StoredFreeResponseFeedback = {
  feedback?: string;
  criteria?: Array<{
    criterionIndex: number;
    awarded: number;
    justification: string;
    spans?: Array<{ start: number; end: number }>;
  }>;
};

/**
 * The stored per-criterion marks joined to the rubric they belong to. Undefined when the answer
 * was never marked criterion by criterion (skipped, out of time, or graded before this existed),
 * so the review falls back to the rubric and overall feedback alone.
 */
function criterionGradesFor(
  rubric: Rubric,
  stored: StoredFreeResponseFeedback["criteria"],
): CriterionGrade[] | undefined {
  if (!stored?.length) return undefined;
  const byIndex = new Map(stored.map((entry) => [entry.criterionIndex, entry]));
  return rubric.criteria.map((criterion, index) => {
    const entry = byIndex.get(index);
    return {
      criterion: criterion.criterion,
      points: criterion.points,
      awarded: entry?.awarded ?? 0,
      justification: entry?.justification ?? "",
      spans: entry?.spans ?? [],
    };
  });
}

/** Brings older stored grade payloads up to date for review. */
export function hydrateAssessmentResult(
  result: AssessmentResult,
  extras: { takerUsername?: string | null; contributions?: string | null },
): AssessmentResult {
  return {
    ...result,
    administratorEmail: administratorEmailForSet(result.questionSetId),
    takerUsername: result.takerUsername ?? extras.takerUsername ?? null,
    contributions: result.contributions ?? extras.contributions ?? "",
    questions: (result.questions ?? []).map((question) =>
      question.type === "free_response"
        ? { ...question, rubric: withoutGeneratedFixedRubricAdditions(question.rubric) }
        : question,
    ),
  };
}

function administratorEmailForSet(questionSetId: string): string | null {
  return db.select({ email: users.verifiedEmail }).from(questionSets)
    .innerJoin(users, eq(users.id, questionSets.ownerUserId))
    .where(eq(questionSets.id, questionSetId)).get()?.email ?? null;
}

export function buildResult(input: {
  attemptId: string;
  questionSetId: string;
  takerUsername: string | null;
  paperName: string;
  materialKind?: MaterialKind;
  contributions: string;
  order: string[];
  questions: StoredQuestion[];
  answers: Array<typeof attemptAnswers.$inferSelect>;
}): AssessmentResult {
  const questionById = new Map(input.questions.map((question) => [question.id, question]));
  const answerByQuestion = new Map(input.answers.map((answer) => [answer.questionId, answer]));

  const reviews = input.order.map((questionId): QuestionReview => {
    const question = questionById.get(questionId);
    const answer = answerByQuestion.get(questionId);
    if (!question || !answer || answer.score === null) {
      throw new Error("Attempt grading is incomplete.");
    }
    const timing: QuestionTiming & {
      warmup: boolean;
      skipped: boolean;
      timedOut: boolean;
    } = {
      durationMs: answer.durationMs ?? null,
      firstInteractionMs: answer.firstInteractionMs ?? null,
      warmup: isWarmup(question),
      skipped: answer.skipped,
      timedOut: answer.timedOut,
    };
    if (question.type === "fill_blank") {
      const feedback = JSON.parse(answer.feedbackJson ?? "{}") as {
        blanks?: FillReview["blanks"];
      };
      return {
        ...timing,
        type: "fill_blank",
        questionId,
        segments: question.segments,
        score: answer.score,
        blanks: feedback.blanks ?? [],
      };
    }
    if (question.type === "multiple_choice") {
      const selectedOptionId =
        (JSON.parse(answer.answerJson ?? "{}") as { optionId?: string }).optionId ?? null;
      return {
        ...timing,
        type: "multiple_choice",
        questionId,
        prompt: question.prompt,
        options: question.options,
        selectedOptionId,
        correctOptionId: question.correctOptionId,
        correct: selectedOptionId === question.correctOptionId,
        rationale: question.rationale,
        score: answer.score,
      };
    }
    const stored = JSON.parse(answer.feedbackJson ?? "{}") as StoredFreeResponseFeedback;
    return {
      ...timing,
      type: "free_response",
      questionId,
      prompt: question.prompt,
      ...(question.fixedPrompt ? { fixedPrompt: question.fixedPrompt } : {}),
      response: (JSON.parse(answer.answerJson ?? "{}") as { response?: string }).response ?? "",
      rubric: withoutGeneratedFixedRubricAdditions(question.rubric),
      score: answer.score,
      feedback: stored.feedback ?? "",
      criterionGrades: criterionGradesFor(question.rubric, stored.criteria),
    };
  });

  // Warm-ups are graded and reviewed but contribute nothing to the headline number, so a
  // near-certain 100 cannot inflate the score.
  const scoredReviews = reviews.filter((review) => !review.warmup);
  const overallScore =
    scoredReviews.reduce((sum, review) => sum + review.score, 0) /
    Math.max(scoredReviews.length, 1);
  return {
    attemptId: input.attemptId,
    questionSetId: input.questionSetId,
    administratorEmail: administratorEmailForSet(input.questionSetId),
    takerUsername: input.takerUsername,
    paperName: input.paperName,
    ...(input.materialKind === "code" ? { materialKind: "code" as const } : {}),
    contributions: input.contributions,
    overallScore: scoredReviews.length ? Math.round(overallScore * 10) / 10 : 0,
    scoredQuestionCount: scoredReviews.length,
    warmupQuestionCount: reviews.length - scoredReviews.length,
    questions: reviews,
  };
}
