import "server-only";

import { isDeepStrictEqual } from "node:util";
import { and, eq, exists, isNotNull, isNull, lte, ne, or } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import { attemptAnswers, attempts, conferenceSubmissions, questionSetRevisions, questionSets } from "@/db/schema";
import { questionRubricSettings, rubricCards } from "@/lib/question-rubric-settings";
import {
  compileFixedRubric, fixedRubricEditDraftSchema, fixedRubricProblems, fixedRubricSchema, GRADING_SUMMARY_SEPARATOR,
  parseSegments, validateModelRubricPoints, withoutGeneratedFixedRubricAdditions,
  type QuizChoice, type StoredFreeResponseQuestion, type StoredQuestion, type Rubric,
} from "@/lib/quiz";

const nonblank = z.string().refine((value) => value.trim().length > 0, "Enter nonblank text.");
const choice = z.object({ id: z.string().min(1), label: nonblank });
const points = z.number().min(0).max(100);
const modelDraftSchema = z.object({
  summary: z.string(),
  gradingNote: z.string().optional(),
  sampleAnswers: z.object({ partial: z.string(), full: z.string() }).optional(),
  criteria: z.array(z.object({
    criterion: z.string(),
    guidance: z.string(),
    points,
    allowedPoints: z.array(points).min(1).optional(),
  })),
});
const rubricSettingsEdit = z.object({
  mode: z.enum(["manual", "model"]),
  manual: fixedRubricEditDraftSchema.optional(),
  model: modelDraftSchema.optional(),
  instructions: z.string().max(20_000),
  manualReviewed: z.boolean().optional(),
});
const editableFields = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("multiple_choice"), prompt: nonblank,
    options: z.array(choice).min(2, "Keep at least two options."),
    correctOptionId: z.string(), rationale: z.string(),
  }),
  z.object({
    type: z.literal("fill_blank"), prompt: nonblank,
    choices: z.array(choice).min(1, "Keep at least one word-bank choice."),
    keys: z.array(z.string()).min(1),
  }),
  z.object({
    type: z.literal("free_response"), prompt: nonblank,
    rubricSettings: rubricSettingsEdit.optional(),
    rubric: modelDraftSchema.optional(),
  }),
]);
export type QuestionChanges = z.infer<typeof editableFields>;

const editRequest = z.object({
  expectedRevision: z.number().int().nonnegative(),
  name: z.string().trim().max(120, "Test names are limited to 120 characters.").optional(),
  questions: z.array(z.object({
    id: z.string().min(1),
    changes: editableFields.optional(),
  })).min(1, "Keep at least one question.").optional(),
}).refine(({ name, questions }) => name !== undefined || questions !== undefined, "Nothing to update.");

export class QuestionEditConflict extends Error {
  constructor() {
    super("This test changed while you were editing. Reopen the overview to get the latest questions.");
  }
}

function choiceMap(choices: QuizChoice[]) {
  const byId = new Map(choices.map((choice) => [choice.id, choice]));
  if (byId.size !== choices.length) throw new Error("Choice IDs must be unique.");
  return byId;
}

function checkedModelRubric(rubric: Rubric) {
  if (!rubric.criteria.length || rubric.criteria.some(({ criterion, guidance }) => !criterion.trim() || !guidance.trim())) {
    throw new Error("Fill in each criterion and its grading guidance.");
  }
  validateModelRubricPoints(rubric);
  for (const { points, allowedPoints } of rubric.criteria) {
    if (allowedPoints && (new Set(allowedPoints).size !== allowedPoints.length || allowedPoints.some((level) => level > points))) {
      throw new Error("Allowed scores must be unique and within the criterion’s points.");
    }
  }
  return {
    ...rubric,
    criteria: rubric.criteria.map((criterion) => criterion.allowedPoints
      ? { ...criterion, allowedPoints: [...criterion.allowedPoints].sort((a, b) => a - b) }
      : criterion),
  };
}

function editFreeResponse(
  question: StoredFreeResponseQuestion,
  changes: Extract<QuestionChanges, { type: "free_response" }>,
  card: Parameters<typeof questionRubricSettings>[1],
): StoredFreeResponseQuestion {
  const original = questionRubricSettings(question, card);
  if (!changes.rubricSettings) {
    if (!changes.rubric || original.mode !== "model") throw new Error("Choose a rubric mode and its rubric.");
    const rubric = checkedModelRubric(changes.rubric);
    return { ...question, prompt: changes.prompt, rubric, rubricSettings: { ...original, model: rubric } };
  }
  const { manualReviewed, ...settings } = changes.rubricSettings;
  const needsReview = original.manualNeedsReview === true && !manualReviewed;
  let rubric: Rubric;
  if (settings.mode === "manual") {
    const manual = settings.manual;
    if (!manual) throw new Error("Set up a manual rubric.");
    if (needsReview) {
      if (original.mode !== "manual" || !isDeepStrictEqual(original.manual, manual)) {
        throw new Error("Review the recovered manual rubric before using it.");
      }
      // Editing the wording or the inactive draft must preserve the published legacy rules.
      rubric = withoutGeneratedFixedRubricAdditions(question.rubric);
    } else {
      const validated = fixedRubricSchema.safeParse(manual);
      if (!validated.success) throw new Error(`Manual rubric. ${validated.error.issues[0].message}`);
      const problems = fixedRubricProblems(validated.data);
      if (problems.length) throw new Error(problems.join(" "));
      rubric = compileFixedRubric(validated.data);
    }
  } else {
    if (!settings.model) throw new Error("Generate a model-written rubric before saving.");
    rubric = checkedModelRubric(settings.model);
    settings.model = rubric;
  }
  return {
    ...question,
    prompt: !question.fixedPrompt && rubric.fixed && rubric.summary.trim()
      ? changes.prompt + GRADING_SUMMARY_SEPARATOR + rubric.summary
      : changes.prompt,
    ...(question.fixedPrompt ? { fixedPrompt: rubric.fixed && rubric.summary.trim() ? { gradingSummary: rubric.summary } : {} } : {}),
    rubric,
    rubricSettings: { ...settings, ...(needsReview ? { manualNeedsReview: true } : {}) },
  };
}

function applyEdit(question: StoredQuestion, changes: QuestionChanges, cards: ReturnType<typeof rubricCards>): StoredQuestion {
  if (question.type === "multiple_choice" && changes.type === "multiple_choice") {
    if (!choiceMap(changes.options).has(changes.correctOptionId)) {
      throw new Error("Select a correct option from the remaining choices.");
    }
    return { ...question, ...changes };
  }
  if (question.type === "fill_blank" && changes.type === "fill_blank") {
    if (changes.keys.length !== question.blanks.length) throw new Error("Choose an answer for every blank.");
    const choices = choiceMap(changes.choices);
    const numberedBlanks = new Map(question.blanks.map((blank, index) => [String(index + 1), blank]));
    const segments = parseSegments(changes.prompt, new Set(numberedBlanks.keys())).map((segment) =>
      segment.type === "text" ? segment : { ...segment, blankId: numberedBlanks.get(segment.blankId)!.id },
    );
    const blanks = question.blanks.map((blank, index) => {
      const choice = choices.get(changes.keys[index]);
      if (!choice) throw new Error(`Select a word-bank choice for blank ${index + 1}.`);
      return { ...blank, answer: choice.label, correctChoiceId: choice.id };
    });
    return { ...question, segments, blanks, choices: changes.choices };
  }
  if (question.type === "free_response" && changes.type === "free_response") {
    return editFreeResponse(question, changes, cards.get(question.blockId));
  }
  throw new Error("The question type cannot be changed.");
}

export function publishQuestionEdits(questionSetId: string, ownerUserId: string, input: unknown) {
  const parsed = editRequest.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const index = issue.path[0] === "questions" ? issue.path[1] : undefined;
    throw new Error(typeof index === "number" ? `Question ${index + 1}. ${issue.message}` : issue.message);
  }
  return db.transaction((tx) => {
    const set = tx.select().from(questionSets)
      .where(and(eq(questionSets.id, questionSetId), eq(questionSets.ownerUserId, ownerUserId))).get();
    if (!set) throw new Error("Question set not found.");
    if (parsed.data.expectedRevision !== set.questionRevision) throw new QuestionEditConflict();

    const original = JSON.parse(set.questionsJson) as StoredQuestion[];
    const cards = rubricCards(set.configJson);
    const byId = new Map(original.map((question) => [question.id, question]));
    const used = new Set<string>();
    const questions = parsed.data.questions?.map(({ id, changes }, index) => {
      const question = byId.get(id);
      if (!question || used.has(id)) throw new Error(`Question ${index + 1} is unknown or listed twice.`);
      used.add(id);
      try {
        return changes ? applyEdit(question, changes, cards) : question;
      } catch (error) {
        if (error instanceof Error) throw new Error(`Question ${index + 1}. ${error.message}`);
        throw error;
      }
    });
    const name = parsed.data.name === undefined ? set.name : parsed.data.name || null;
    if (!questions || isDeepStrictEqual(questions, original)) {
      if (name !== set.name) tx.update(questionSets).set({ name }).where(eq(questionSets.id, set.id)).run();
      return;
    }

    const unpinned = and(eq(attempts.questionSetId, set.id), isNull(attempts.questionRevision));
    // Pin attempts that began before revision tracking, including an exam where the
    // setup clock expired before the worker had a chance to record the start.
    tx.update(attempts).set({ questionRevision: set.questionRevision }).where(and(unpinned, or(
      ne(attempts.status, "active"),
      isNotNull(attempts.activeQuestionStartedAt),
      exists(tx.select({ id: attemptAnswers.id }).from(attemptAnswers)
        .where(eq(attemptAnswers.attemptId, attempts.id))),
      exists(tx.select({ id: conferenceSubmissions.id }).from(conferenceSubmissions)
        .where(and(
          eq(conferenceSubmissions.attemptId, attempts.id),
          eq(conferenceSubmissions.requireSeb, true),
          or(isNotNull(conferenceSubmissions.examStartedAt), lte(conferenceSubmissions.setupEndsAt, Date.now())),
        ))),
    ))).run();
    const pinned = tx.select({ id: attempts.id }).from(attempts)
      .where(and(eq(attempts.questionSetId, set.id), eq(attempts.questionRevision, set.questionRevision))).get();
    if (pinned) {
      tx.insert(questionSetRevisions).values({
        questionSetId: set.id, revision: set.questionRevision, questionsJson: set.questionsJson,
      }).run();
    }
    tx.update(questionSets)
      .set({ name, questionsJson: JSON.stringify(questions), questionRevision: set.questionRevision + 1 })
      .where(eq(questionSets.id, set.id)).run();
    tx.update(attempts).set({ questionOrderJson: JSON.stringify(questions.map(({ id }) => id)), currentIndex: 0 })
      .where(unpinned).run();
  }, { behavior: "immediate" });
}
