import "server-only";

import { and, count, desc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";

import { db } from "@/db";
import { attemptAnswers, attempts, conferenceSubmissions, jobs, questionSets, studyTemplates, testFolders } from "@/db/schema";
import { testCode } from "@/lib/test-code";
import { ownedTestFolder } from "@/lib/test-folders";
import { readStoredAllowlist, serializeAllowlist } from "@/lib/allowlist";
import { manuscriptPath } from "@/lib/manuscripts";
import { questionRubricSettings, rubricCards } from "@/lib/question-rubric-settings";
import { queueFileDeletions, queueJobFileDeletions, runFileCleanup } from "@/lib/account-deletion";
import {
  isWarmup,
  isInvitationTemplate,
  materialKindOf,
  questionBlockName,
  withoutGeneratedFixedRubricAdditions,
  type ApiKeyPayer,
  type AttemptListEntry,
  type CreatedTestEntry,
  type MaterialUploader,
  type QuestionSetListEntry,
  type QuestionSetOverview,
  type StudyTemplateConfig,
  type StoredQuestion,
} from "@/lib/quiz";

const LIST_LIMIT = 200;

/**
 * The name a creator knows a set's test by. A set generated for one taker from an invitation
 * template is filed under that template on the dashboard, and is itself named after the uploaded
 * file, so it takes the template's name. Any other set uses its own name.
 */
export async function questionSetTestLabel(questionSetId: string): Promise<string> {
  const row = await db
    .select({
      name: questionSets.name,
      paperName: questionSets.paperName,
      templateName: studyTemplates.name,
      templateApiKeyPayer: studyTemplates.apiKeyPayer,
      templateMaterialUploader: studyTemplates.materialUploader,
    })
    .from(questionSets)
    .leftJoin(studyTemplates, eq(studyTemplates.id, questionSets.sourceTemplateId))
    .where(eq(questionSets.id, questionSetId))
    .get();
  if (!row) return "";
  const fromInvitation =
    row.templateName !== null &&
    (row.templateApiKeyPayer !== "creator" || row.templateMaterialUploader !== "creator");
  return fromInvitation && row.templateName?.trim()
    ? row.templateName.trim()
    : questionSetLabel(row.name, row.paperName);
}

/** A set always has something readable to show, even when it was never named. */
export function questionSetLabel(name: string | null, paperName: string) {
  return name?.trim() || paperName;
}

export async function listQuestionSets(ownerUserId: string): Promise<QuestionSetListEntry[]> {
  const sets = await db
    .select()
    .from(questionSets)
    .where(eq(questionSets.ownerUserId, ownerUserId))
    .orderBy(desc(questionSets.createdAt))
    .limit(LIST_LIMIT);

  const attemptCounts = await db
    .select({ questionSetId: attempts.questionSetId, total: count() })
    .from(attempts)
    .groupBy(attempts.questionSetId);
  const countBySet = new Map(attemptCounts.map((row) => [row.questionSetId, row.total]));

  return sets.map((set) => ({
    id: set.id,
    name: set.name?.trim() ?? "",
    label: questionSetLabel(set.name, set.paperName),
    paperName: set.paperName,
    modelId: set.modelId,
    questionCount: (JSON.parse(set.questionsJson) as StoredQuestion[]).length,
    attemptCount: countBySet.get(set.id) ?? 0,
    createdAt: set.createdAt,
  }));
}

/**
 * A saved set's contents, without creating an attempt to see them.
 *
 * The plan page can only show a set's items once an attempt exists, which made inspecting a bank
 * cost an attempt. Items come back in generation order — warm-ups only move to the front when an
 * attempt is built, so this is the set as stored rather than as it will be asked.
 */
export async function getQuestionSetOverview(id: string, ownerUserId: string): Promise<QuestionSetOverview> {
  const set = await db.select().from(questionSets).where(and(eq(questionSets.id, id), eq(questionSets.ownerUserId, ownerUserId))).get();
  if (!set) throw new Error("Question set not found.");

  const attemptTotal = await db
    .select({ total: count() })
    .from(attempts)
    .where(eq(attempts.questionSetId, id))
    .get();
  const questions = JSON.parse(set.questionsJson) as StoredQuestion[];
  const cards = rubricCards(set.configJson);
  return {
    id: set.id,
    questionRevision: set.questionRevision,
    ...(set.folderId ? { testCode: testCode(set.id) } : {}),
    name: set.name?.trim() ?? "",
    label: questionSetLabel(set.name, set.paperName),
    paperName: set.paperName,
    modelId: set.modelId,
    pdfEngine: set.pdfEngine,
    materialKind: set.materialKind === "code" ? "code" : "pdf",
    overallTimeLimitSeconds: set.overallTimeLimitSeconds,
    requireSeb: set.requireSeb,
    attemptCount: attemptTotal?.total ?? 0,
    createdAt: set.createdAt,
        takerAllowlist: readStoredAllowlist(set.takerAllowlistJson),
    apiKeyPayer: set.apiKeyPayer as ApiKeyPayer,
    materialUploader: set.materialUploader as MaterialUploader, items: questions.map((question, index) => ({
      position: index + 1,
      questionId: question.id,
      type: question.type,
      blockName: questionBlockName(question),
      description: question.description?.trim() ?? "",
      warmup: isWarmup(question),
      question: question.type === "free_response"
        ? {
            ...question,
            rubric: withoutGeneratedFixedRubricAdditions(question.rubric),
            rubricSettings: questionRubricSettings(question, cards.get(question.blockId)),
          }
        : question,
    })),
  };
}

export async function renameQuestionSet(id: string, name: string, ownerUserId: string) {
  const trimmed = name.trim();
  if (trimmed.length > 120) throw new Error("Set names are limited to 120 characters.");
  const result = await db
    .update(questionSets)
    .set({ name: trimmed || null })
    .where(and(eq(questionSets.id, id), eq(questionSets.ownerUserId, ownerUserId)))
    .run();
  if (result.changes !== 1) throw new Error("Question set not found.");
  return trimmed;
}

/**
 * Changes a set's overall time limit after generation.
 *
 * Also applies it to attempts on the set that **have not started** — one prepared the night before
 * would otherwise keep the budget it was created with, and an edit made the morning of a session
 * would silently do nothing for the very attempts about to be run.
 *
 * An attempt already under way is never re-budgeted. That is the whole point of snapshotting the
 * limit onto the attempt: someone answering question four should not have their remaining time
 * change underneath them, in either direction.
 */
export async function setQuestionSetOverallLimit(
  id: string,
  seconds: number | null,
  ownerUserId: string,
): Promise<{ overallTimeLimitSeconds: number | null; attemptsUpdated: number }> {
  if (seconds !== null && (!Number.isInteger(seconds) || seconds < 30 || seconds > 21_600)) {
    throw new Error("An overall limit must be between 30 seconds and 6 hours.");
  }

  // The SEB exam clock runs on this limit; without one a proctored attempt would end at once.
  const updated = await db
    .update(questionSets)
    .set({ overallTimeLimitSeconds: seconds })
    .where(and(eq(questionSets.id, id), eq(questionSets.ownerUserId, ownerUserId),
      ...(seconds === null ? [eq(questionSets.requireSeb, false)] : [])))
    .run();
  if (updated.changes !== 1 && seconds === null) {
    const proctored = await db.select({ id: questionSets.id }).from(questionSets)
      .where(and(eq(questionSets.id, id), eq(questionSets.ownerUserId, ownerUserId),
        eq(questionSets.requireSeb, true))).get();
    if (proctored) throw new Error("A test that requires Safe Exam Browser needs an overall time limit.");
  }
  if (updated.changes !== 1) throw new Error("Question set not found.");

  const active = await db
    .select({ id: attempts.id })
    .from(attempts)
    .where(and(eq(attempts.questionSetId, id), eq(attempts.status, "active")));
  if (active.length === 0) return { overallTimeLimitSeconds: seconds, attemptsUpdated: 0 };

  const startedIds = new Set(
    (
      await db
        .select({ attemptId: attemptAnswers.attemptId })
        .from(attemptAnswers)
        .where(inArray(attemptAnswers.attemptId, active.map((row) => row.id)))
    ).map((row) => row.attemptId),
  );
  const unstarted = active.filter((row) => !startedIds.has(row.id)).map((row) => row.id);
  if (unstarted.length === 0) return { overallTimeLimitSeconds: seconds, attemptsUpdated: 0 };

  await db
    .update(attempts)
    .set({ overallTimeLimitSeconds: seconds })
    .where(inArray(attempts.id, unstarted))
    .run();
  return { overallTimeLimitSeconds: seconds, attemptsUpdated: unstarted.length };
}

export async function setQuestionSetAllowlist(
  id: string,
  ownerUserId: string,
  allowlist: string[] | null,
) {
  const result = await db
    .update(questionSets)
    .set({ takerAllowlistJson: serializeAllowlist(allowlist) })
    .where(and(eq(questionSets.id, id), eq(questionSets.ownerUserId, ownerUserId)))
    .run();
  if (result.changes !== 1) throw new Error("Question set not found.");
  return allowlist;
}

/**
 * Deletes a set and, by foreign-key cascade, every attempt on it and every answer in those
 * attempts. `foreign_keys = ON` is set when the connection opens, so the cascade chains
 * from question_sets through attempts to attempt_answers.
 *
 */
function removeQuestionSet(id: string, ownerUserId: string) {
  const owned = db.select({ id: questionSets.id }).from(questionSets)
    .where(and(eq(questionSets.id, id), eq(questionSets.ownerUserId, ownerUserId))).get();
  if (!owned) throw new Error("Question set not found.");
  const children = db.select().from(attempts).where(eq(attempts.questionSetId, id)).all();
  const childIds = new Set(children.map((attempt) => attempt.id));
  const submitted = db.select().from(conferenceSubmissions).where(eq(conferenceSubmissions.questionSetId, id)).all();
  const generationIds = new Set(submitted.map((entry) => entry.generationJobId));
  const relatedJobs = db.select().from(jobs).all().filter((job) =>
    childIds.has(job.attemptId ?? "") || generationIds.has(job.id) || JSON.parse(job.payloadJson).questionSetId === id,
  );
  queueJobFileDeletions(relatedJobs);
  if (relatedJobs.length) db.delete(jobs).where(inArray(jobs.id, relatedJobs.map((job) => job.id))).run();
  db.delete(conferenceSubmissions).where(eq(conferenceSubmissions.questionSetId, id)).run();
  queueFileDeletions([manuscriptPath(id, "pdf"), manuscriptPath(id, "code")]);
  const result = db.delete(questionSets).where(and(eq(questionSets.id, id), eq(questionSets.ownerUserId, ownerUserId))).run();
  if (result.changes !== 1) throw new Error("Question set not found.");
}

export async function deleteQuestionSet(id: string, ownerUserId: string) {
  db.transaction(() => removeQuestionSet(id, ownerUserId));
  runFileCleanup();
}

export function deleteTestFolder(id: string, ownerUserId: string) {
  db.transaction(() => {
    ownedTestFolder(id, ownerUserId);
    const children = db.select({ id: questionSets.id }).from(questionSets)
      .where(and(eq(questionSets.folderId, id), eq(questionSets.ownerUserId, ownerUserId))).all();
    for (const child of children) removeQuestionSet(child.id, ownerUserId);
    queueJobFileDeletions(db.select().from(jobs).where(eq(jobs.folderId, id)).all());
    db.delete(testFolders).where(eq(testFolders.id, id)).run();
  }, { behavior: "immediate" });
  runFileCleanup();
}

/**
 * Opens or closes an attempt's participant link.
 *
 * Deliberately allowed on an attempt that is already under way: closing one halts it at the
 * next request, which is how a session that has run out of time is stopped.
 */
function requireOwnedAttempt(id: string, ownerUserId: string) {
  const row = db.select({ questionSetId: attempts.questionSetId, materialUploader: questionSets.materialUploader, imported: attempts.imported }).from(attempts)
    .innerJoin(questionSets, eq(questionSets.id, attempts.questionSetId))
    .where(and(eq(attempts.id, id), eq(questionSets.ownerUserId, ownerUserId))).get();
  if (!row) throw new Error("Attempt not found.");
  return row;
}

export async function setAttemptLinkEnabled(id: string, enabled: boolean, ownerUserId: string) {
  const attempt = requireOwnedAttempt(id, ownerUserId);
  if (attempt.imported) throw new Error("Imported attempts do not have participant links.");
  const result = await db
    .update(attempts)
    .set({ linkEnabled: enabled })
    .where(eq(attempts.id, id))
    .run();
  if (result.changes !== 1) throw new Error("Attempt not found.");
  return enabled;
}

export async function deleteAttempt(id: string, ownerUserId: string) {
  db.transaction(() => {
    const set = requireOwnedAttempt(id, ownerUserId);
    if (set.materialUploader === "taker") {
      const otherAttempt = db.select({ id: attempts.id }).from(attempts)
        .where(and(eq(attempts.questionSetId, set.questionSetId), ne(attempts.id, id))).get();
      if (!otherAttempt) {
        removeQuestionSet(set.questionSetId, ownerUserId);
        return;
      }
    }
    const submitted = db.select().from(conferenceSubmissions).where(eq(conferenceSubmissions.attemptId, id)).all();
    const generationIds = new Set(submitted.map((entry) => entry.generationJobId));
    const relatedJobs = db.select().from(jobs).all().filter((job) => job.attemptId === id || generationIds.has(job.id));
    queueJobFileDeletions(relatedJobs);
    if (relatedJobs.length) db.delete(jobs).where(inArray(jobs.id, relatedJobs.map((job) => job.id))).run();
    db.delete(conferenceSubmissions).where(eq(conferenceSubmissions.attemptId, id)).run();
    const result = db.delete(attempts).where(eq(attempts.id, id)).run();
    if (result.changes !== 1) throw new Error("Attempt not found.");
  }, { behavior: "immediate" });
  runFileCleanup();
}

/**
 * Wipes an attempt's progress and returns it to the state a freshly created attempt is in.
 *
 * Every answer row goes — responses, timings, first-interaction stamps, per-question scores and
 * grader feedback — along with the attempt's own grade. What survives is the attempt's identity:
 * the same ID, so a link already handed out still works, and the same question order, so a reset
 * is a clean re-run of the identical instrument rather than a new draw.
 *
 * A taker-assigned response remains available through the reusable set link after reset.
 *
 * The overall budget is re-read from the question set rather than kept, on the same reasoning
 * `createAttempt` uses — the snapshot exists to protect an attempt that is *under way* from an
 * edit to its set, and after a reset nothing is under way.
 *
 * Allowed on a graded attempt, deliberately: discarding a completed run under conditions the
 * researcher wants to throw away is the main reason this exists. The confirmation lives in the
 * interface, since the loss is not recoverable here.
 */
export async function resetAttempt(id: string, ownerUserId: string): Promise<{
  answersCleared: number;
  overallTimeLimitSeconds: number | null;
}> {
  return db.transaction((tx) => {
    const row = tx.select({ attempt: attempts, set: questionSets }).from(attempts)
      .innerJoin(questionSets, eq(questionSets.id, attempts.questionSetId))
      .where(and(eq(attempts.id, id), eq(questionSets.ownerUserId, ownerUserId))).get();
    if (!row) throw new Error("Attempt not found.");
    const { attempt, set } = row;
    if (attempt.imported) throw new Error("An imported attempt cannot be reset.");
    const cleared = tx.delete(attemptAnswers).where(eq(attemptAnswers.attemptId, id)).run();
    const hadStarted = cleared.changes > 0 || attempt.activeQuestionStartedAt !== null || attempt.status !== "active";
    tx.update(attempts).set({
      currentIndex: 0,
      questionRevision: attempt.questionRevision ?? (hadStarted ? set.questionRevision : null),
      activeQuestionStartedAt: null,
      status: "active",
      score: null,
      gradingJson: null,
      completedAt: null,
      linkEnabled: Boolean(attempt.takerUserId),
      overallTimeLimitSeconds: set.overallTimeLimitSeconds,
    }).where(eq(attempts.id, id)).run();
    // A proctored attempt's clock and SEB session live on its submission row. Left as they
    // were, the rerun would start with the old exam already over.
    tx.update(conferenceSubmissions).set({
      launchHash: null,
      launchExpiresAt: null,
      sebSessionHash: null,
      sebSessionExpiresAt: null,
      sebFinishedAt: null,
      setupEndsAt: null,
      examStartedAt: null,
      lastCheckInAt: null,
      recoveredOutages: 0,
      disqualification: null,
      updatedAt: new Date().toISOString(),
    }).where(and(eq(conferenceSubmissions.attemptId, id), eq(conferenceSubmissions.requireSeb, true))).run();
    return { answersCleared: cleared.changes, overallTimeLimitSeconds: set.overallTimeLimitSeconds };
  }, { behavior: "immediate" });
}

export async function listAttempts(ownerUserId: string): Promise<AttemptListEntry[]> {
  const rows = await db
    .select({
      id: attempts.id,
      questionSetId: attempts.questionSetId,
      status: attempts.status,
      score: attempts.score,
      randomize: attempts.randomize,
      linkEnabled: attempts.linkEnabled,
      questionOrderJson: attempts.questionOrderJson,
      createdAt: attempts.createdAt,
      completedAt: attempts.completedAt,
      setName: questionSets.name,
      paperName: questionSets.paperName,
      materialKind: questionSets.materialKind,
      takerUsername: attempts.takerUsername,
      imported: attempts.imported,
    })
    .from(attempts)
    .innerJoin(questionSets, eq(questionSets.id, attempts.questionSetId))
    .where(eq(questionSets.ownerUserId, ownerUserId))
    .orderBy(desc(attempts.createdAt))
    .limit(LIST_LIMIT);

  const answered = await db
    .select({ attemptId: attemptAnswers.attemptId, total: count(), withAnswer: count(attemptAnswers.answerJson) })
    .from(attemptAnswers)
    .where(isNotNull(attemptAnswers.submittedAt))
    .groupBy(attemptAnswers.attemptId);
  const answeredByAttempt = new Map(answered.map((row) => [row.attemptId, row]));

  return rows.map((row) => ({
    id: row.id,
    questionSetId: row.questionSetId,
    setLabel: questionSetLabel(row.setName, row.paperName),
    paperName: row.paperName,
    materialKind: row.materialKind === "code" ? "code" : "pdf",
    takerUsername: row.takerUsername ?? null,
    imported: row.imported,
    status: row.status,
    score: row.score,
    randomize: row.randomize,
    linkEnabled: row.linkEnabled,
    answeredCount: (row.imported ? answeredByAttempt.get(row.id)?.withAnswer : answeredByAttempt.get(row.id)?.total) ?? 0,
    totalQuestions: (JSON.parse(row.questionOrderJson) as string[]).length,
    createdAt: row.createdAt,
    completedAt: row.completedAt,
  }));
}

/**
 * The creator dashboard's real hierarchy.
 *
 * Immediately generated tests are question sets. Any workflow that needs a test-taker choice is
 * an invitation template whose per-taker generated sets are folded into the template.
 */
export async function listCreatedTests(ownerUserId: string): Promise<CreatedTestEntry[]> {
  const [sets, templates, rows, answered, folders] = await Promise.all([
    db
      .select()
      .from(questionSets)
      .where(eq(questionSets.ownerUserId, ownerUserId))
      .orderBy(desc(questionSets.createdAt)),
    db
      .select()
      .from(studyTemplates)
      .where(eq(studyTemplates.ownerUserId, ownerUserId))
      .orderBy(desc(studyTemplates.createdAt)),
    db
      .select({
        id: attempts.id,
        questionSetId: attempts.questionSetId,
        status: attempts.status,
        score: attempts.score,
        randomize: attempts.randomize,
        linkEnabled: attempts.linkEnabled,
        questionOrderJson: attempts.questionOrderJson,
        createdAt: attempts.createdAt,
        completedAt: attempts.completedAt,
        setName: questionSets.name,
        paperName: questionSets.paperName,
        materialKind: questionSets.materialKind,
        takerUsername: attempts.takerUsername,
        imported: attempts.imported,
        sourceTemplateId: questionSets.sourceTemplateId,
        deletesSet: sql<number>`(${questionSets.materialUploader} = 'taker' AND count(*) OVER (PARTITION BY ${attempts.questionSetId}) = 1)`,
        disqualification: conferenceSubmissions.disqualification,
      })
      .from(attempts)
      .innerJoin(questionSets, eq(questionSets.id, attempts.questionSetId))
      .leftJoin(conferenceSubmissions, eq(conferenceSubmissions.attemptId, attempts.id))
      .where(eq(questionSets.ownerUserId, ownerUserId))
      .orderBy(desc(attempts.createdAt)),
    db
      .select({ attemptId: attemptAnswers.attemptId, total: count(), withAnswer: count(attemptAnswers.answerJson) })
      .from(attemptAnswers)
      .where(isNotNull(attemptAnswers.submittedAt))
      .groupBy(attemptAnswers.attemptId),
    db.select().from(testFolders).where(eq(testFolders.ownerUserId, ownerUserId)).all(),
  ]);
  const answeredByAttempt = new Map(answered.map((row) => [row.attemptId, row]));
  const attemptsBySet = new Map<string, CreatedTestEntry["attempts"]>();
  const attemptsByTemplate = new Map<string, CreatedTestEntry["attempts"]>();

  for (const row of rows) {
    const entry = {
      deletesSet: Boolean(row.deletesSet),
      id: row.id,
      questionSetId: row.questionSetId,
      setLabel: questionSetLabel(row.setName, row.paperName),
      paperName: row.paperName,
      materialKind: row.materialKind === "code" ? "code" : "pdf",
      takerUsername: row.takerUsername ?? null,
      imported: row.imported,
      status: row.status,
      score: row.score,
      randomize: row.randomize,
      linkEnabled: row.linkEnabled,
      answeredCount: (row.imported ? answeredByAttempt.get(row.id)?.withAnswer : answeredByAttempt.get(row.id)?.total) ?? 0,
      totalQuestions: (JSON.parse(row.questionOrderJson) as string[]).length,
      createdAt: row.createdAt,
      completedAt: row.completedAt,
      ...(row.disqualification ? { disqualification: row.disqualification } : {}),
    } satisfies CreatedTestEntry["attempts"][number];
    const bySet = attemptsBySet.get(row.questionSetId) ?? [];
    bySet.push(entry);
    attemptsBySet.set(row.questionSetId, bySet);
    if (row.sourceTemplateId) {
      const byTemplate = attemptsByTemplate.get(row.sourceTemplateId) ?? [];
      byTemplate.push(entry);
      attemptsByTemplate.set(row.sourceTemplateId, byTemplate);
    }
  }

  const invitationTemplates = templates.filter(
    (template) =>
      isInvitationTemplate({ ...template, config: JSON.parse(template.configJson) }),
  );
  const invitationTemplateIds = new Set(invitationTemplates.map((template) => template.id));
  const generatedTests: CreatedTestEntry[] = sets
    .filter(
      (set) => !set.folderId && (!set.sourceTemplateId || !invitationTemplateIds.has(set.sourceTemplateId)),
    )
    .map((set) => ({
      id: set.id,
      apiKeyPayer: set.apiKeyPayer === "taker" ? "taker" : "creator",
      materialUploader: set.materialUploader === "taker" ? "taker" : "creator",
      materialKind: set.materialKind === "code" ? "code" : "pdf",
      name: questionSetLabel(set.name, set.paperName),
      modelId: set.modelId,
      questionCount: (JSON.parse(set.questionsJson) as StoredQuestion[]).length,
      invitationEnabled: Boolean(set.shareToken),
      invitationPath: set.shareToken ? `/take/${set.shareToken}` : null,
      createdAt: set.createdAt,
      takerAllowlist: readStoredAllowlist(set.takerAllowlistJson),
      attempts: attemptsBySet.get(set.id) ?? [],
    }));
  const invitationTests: CreatedTestEntry[] = invitationTemplates.map((template) => {
    const config = JSON.parse(template.configJson) as StudyTemplateConfig;
    return {
      id: template.id,
      apiKeyPayer: template.apiKeyPayer === "taker" ? "taker" : "creator",
      materialUploader: template.materialUploader === "taker" ? "taker" : "creator",
      materialKind: materialKindOf(config),
      name: template.name,
      modelId: config.modelId,
      questionCount: config.blocks.reduce((total, block) => total + block.count, 0),
      invitationEnabled: Boolean(template.invitationShareToken),
      invitationPath: template.invitationShareToken
        ? `/invite/${template.invitationShareToken}`
        : null,
      createdAt: template.createdAt,
      takerAllowlist: readStoredAllowlist(template.takerAllowlistJson),
      attempts: attemptsByTemplate.get(template.id) ?? [],
    };
  });

  const folderTests: CreatedTestEntry[] = folders.map((folder) => {
    const children = sets.filter((set) => set.folderId === folder.id);
    const setup = JSON.parse(folder.setupJson) as StudyTemplateConfig;
    return {
      id: folder.id, name: folder.name, createdAt: folder.createdAt,
      apiKeyPayer: "creator", materialUploader: "creator", materialKind: materialKindOf(setup),
      modelId: setup.modelId, questionCount: setup.blocks.reduce((total, block) => total + block.count, 0),
      invitationEnabled: false, invitationPath: null, takerAllowlist: null,
      attempts: children.flatMap(({ id }) => attemptsBySet.get(id) ?? []),
      children: children.map((set) => ({
        id: set.id, name: questionSetLabel(set.name, set.paperName),
      })),
    };
  });
  return [...generatedTests, ...invitationTests, ...folderTests].sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt),
  );
}

export async function listTakerAttempts(takerUserId: string): Promise<AttemptListEntry[]> {
  const rows = await db
    .select({
      id: attempts.id,
      questionSetId: attempts.questionSetId,
      status: attempts.status,
      score: attempts.score,
      randomize: attempts.randomize,
      linkEnabled: attempts.linkEnabled,
      questionOrderJson: attempts.questionOrderJson,
      createdAt: attempts.createdAt,
      completedAt: attempts.completedAt,
      setName: questionSets.name,
      paperName: questionSets.paperName,
      materialKind: questionSets.materialKind,
      takerUsername: attempts.takerUsername,
    })
    .from(attempts)
    .innerJoin(questionSets, eq(questionSets.id, attempts.questionSetId))
    .where(eq(attempts.takerUserId, takerUserId))
    .orderBy(desc(attempts.createdAt))
    .limit(LIST_LIMIT);
  const answered = await db
    .select({ attemptId: attemptAnswers.attemptId, total: count() })
    .from(attemptAnswers)
    .where(isNotNull(attemptAnswers.submittedAt))
    .groupBy(attemptAnswers.attemptId);
  const answeredByAttempt = new Map(answered.map((row) => [row.attemptId, row.total]));
  const evaluating = rows.length
    ? await db
        .select({ attemptId: jobs.attemptId })
        .from(jobs)
        .where(
          and(
            inArray(jobs.attemptId, rows.map((row) => row.id)),
            inArray(jobs.status, ["queued", "running"]),
          ),
        )
    : [];
  const evaluatingIds = new Set(evaluating.map((row) => row.attemptId));
  return rows.map((row) => ({
    id: row.id,
    questionSetId: row.questionSetId,
    setLabel: questionSetLabel(row.setName, row.paperName),
    paperName: row.paperName,
    materialKind: row.materialKind === "code" ? "code" : "pdf",
    takerUsername: row.takerUsername ?? null,
    status: evaluatingIds.has(row.id) ? "evaluating" : row.status,
    score: row.score,
    randomize: row.randomize,
    linkEnabled: row.linkEnabled,
    answeredCount: answeredByAttempt.get(row.id) ?? 0,
    totalQuestions: (JSON.parse(row.questionOrderJson) as string[]).length,
    createdAt: row.createdAt,
    completedAt: row.completedAt,
  }));
}
