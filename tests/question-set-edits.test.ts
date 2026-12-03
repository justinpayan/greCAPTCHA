import fs from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ token: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => name === "rc_session" && session.token ? { value: session.token } : undefined,
  }),
}));

import { PATCH } from "@/app/api/question-sets/[id]/questions/route";
import { POST as generateRubric } from "@/app/api/question-sets/[id]/questions/[questionId]/rubric/route";
import { db } from "@/db";
import { attemptAnswers, attempts, conferenceSubmissions, questionSetRevisions, questionSets, studyTemplates, users } from "@/db/schema";
import { createAccountSession, registerAccount } from "@/lib/accounts";
import { submitAttempt } from "@/lib/attempt-submit";
import { createAttempt, createQuestionSetShareLink, getAttemptIntro, getAttemptState, loadAttemptContext, navigateAttempt } from "@/lib/attempts";
import { getQuestionSetOverview } from "@/lib/catalog";
import { writeEncryptedFile } from "@/lib/data-encryption";
import { buildAnswerCsv } from "@/lib/export";
import { ensureGraded } from "@/lib/grading";
import { manuscriptPath } from "@/lib/manuscripts";
import { setOpenRouterTransportForTests } from "@/lib/openrouter";
import { saveOpenRouterCredential } from "@/lib/openrouter-credentials";
import { paginateForPrint } from "@/lib/print-layout";
import { updateProctoring } from "@/lib/proctoring";
import {
  compileFixedRubric, GRADING_SUMMARY_SEPARATOR, toPublicQuestion,
  type FixedRubric, type StoredFillQuestion, type StoredFreeResponseQuestion, type StoredMultipleChoiceQuestion,
} from "@/lib/quiz";
import { manualTableFromRubric } from "@/lib/rubric-editing";

const choice: StoredMultipleChoiceQuestion = {
  id: "choice", blockId: "mc", type: "multiple_choice", prompt: "Original choice prompt",
  options: [{ id: "a", label: "Original correct choice" }, { id: "b", label: "Original distractor" }],
  correctOptionId: "a", rationale: "Original explanation",
};
const fill: StoredFillQuestion = {
  id: "fill", blockId: "fill", type: "fill_blank",
  segments: [{ type: "text", value: "Complete the " }, { type: "blank", blankId: "given-blank" }],
  choices: [{ id: "c", label: "Original word" }, { id: "d", label: "Other word" }],
  blanks: [{ id: "given-blank", correctChoiceId: "c", answer: "Original word" }],
};
const free: StoredFreeResponseQuestion = {
  id: "free", blockId: "free", type: "free_response", prompt: "Original free response",
  rubric: { summary: "Original grading summary", criteria: [{ criterion: "Old rule", points: 100, guidance: "Old guidance" }] },
};
const removed = { ...free, id: "removed", prompt: "Question to remove" };
const headers = { host: "localhost", origin: "http://localhost", "Content-Type": "application/json" };
let owner: Awaited<ReturnType<typeof administrator>>;
let other: Awaited<ReturnType<typeof administrator>>;

async function administrator(username: string) {
  const user = await registerAccount({ username, password: "fixture password" });
  db.update(users).set({ verifiedEmail: username + "@example.org", mfaSecret: "fixture-factor" })
    .where(eq(users.id, user.id)).run();
  return { id: user.id, token: await createAccountSession(user.id, { mfaVerified: true }) };
}

beforeAll(async () => {
  owner = await administrator("test-editor");
  other = await administrator("other-editor");
});

function seedSet(id: string) {
  db.insert(questionSets).values({
    id, ownerUserId: owner.id, name: "Editing fixture", paperName: "source.pdf", contributions: "",
    configJson: "{}", questionsJson: JSON.stringify([choice, fill, free, removed]), modelId: "test/editor",
    pdfEngine: "native", apiKeyPayer: "taker", overallTimeLimitSeconds: 600, createdAt: new Date().toISOString(),
  }).run();
}

function publish(id: string, body: unknown, token = owner.token) {
  session.token = token;
  return PATCH(new Request("http://localhost/api/question-sets/" + id + "/questions", {
    method: "PATCH", headers, body: JSON.stringify(body),
  }), { params: Promise.resolve({ id }) });
}

it("renames a test without publishing a question revision", async () => {
  const id = "rename-test";
  seedSet(id);
  const rename = { expectedRevision: 0, name: "  Revised test  " };
  expect((await publish(id, rename, other.token)).status).toBe(404);
  expect((await getQuestionSetOverview(id, owner.id)).name).toBe("Editing fixture");

  const response = await publish(id, rename);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    overview: { name: "Revised test", label: "Revised test", questionRevision: 0 },
  });
  expect((await getQuestionSetOverview(id, owner.id)).items.map(({ questionId }) => questionId))
    .toEqual([choice.id, fill.id, free.id, removed.id]);

  expect((await publish(id, { ...rename, name: "x".repeat(121) })).status).toBe(400);
  expect((await publish(id, { ...rename, name: "Invalid edit", questions: [] })).status).toBe(400);
  expect((await getQuestionSetOverview(id, owner.id)).name).toBe("Revised test");
  const cleared = await publish(id, { ...rename, name: "" });
  expect(await cleared.json()).toMatchObject({ overview: { name: "", label: "source.pdf", questionRevision: 0 } });
});

it("publishes title and question edits, keeps the share link, and uses the original wording and key for started attempts", async () => {
  const id = "edit-shared-set";
  seedSet(id);
  const share = await createQuestionSetShareLink(id, owner.id);
  const { attemptId: started } = await createAttempt({ questionSetId: id });
  const { attemptId: prepared } = await createAttempt({ questionSetId: id });
  expect((await getAttemptIntro(prepared)).started).toBe(false);
  expect((await getAttemptState(started)).attempt?.question).toMatchObject({ prompt: choice.prompt });
  db.update(attemptAnswers).set({ answerJson: JSON.stringify({ type: choice.type, optionId: "a" }) })
    .where(eq(attemptAnswers.attemptId, started)).run();
  // Simulate an attempt that began before revision tracking existed.
  db.update(attempts).set({ questionRevision: null }).where(eq(attempts.id, started)).run();
  const { attemptId: completed } = await createAttempt({ questionSetId: id });
  await submitAttempt(completed, "manual");
  const originalReport = await ensureGraded(completed, "unused");

  const response = await publish(id, { expectedRevision: 0, name: "Revised editing fixture", questions: [
    { id: free.id, changes: {
      type: free.type, prompt: "Compare $x^2$ and $y$.\nExplain your reasoning.",
      rubric: { summary: "New summary", criteria: [{ criterion: "New rule", points: 100, guidance: "New guidance" }] },
    } },
    { id: fill.id, changes: { type: fill.type, prompt: "Use {{1}} here.", choices: [
      { id: "c", label: "New word" }, { id: "d", label: "New correct word" },
    ], keys: ["d"] } },
    { id: choice.id, changes: { type: choice.type, prompt: "New choice prompt", options: [
      { id: "b", label: "New correct choice" }, { id: "e", label: "New distractor" },
    ], correctOptionId: "b", rationale: "New rationale" } },
  ] });
  expect(response.status, await response.clone().text()).toBe(200);
  const { overview } = await response.json() as { overview: Awaited<ReturnType<typeof getQuestionSetOverview>> };
  expect(overview).toMatchObject({ name: "Revised editing fixture", questionRevision: 1 });
  expect(overview.items.map(({ questionId }) => questionId)).toEqual(["free", "fill", "choice"]);
  expect(overview.items[1].question).toMatchObject({
    blanks: [{ id: "given-blank", answer: "New correct word", correctChoiceId: "d" }],
  });
  expect(overview.items[2].question).toMatchObject({ correctOptionId: "b", rationale: "New rationale" });
  expect(paginateForPrint(overview.items).flatMap(({ items }) => items.map(({ questionId }) => questionId)))
    .toEqual(["free", "fill", "choice"]);
  expect(await createQuestionSetShareLink(id, owner.id)).toEqual(share);
  expect((await getAttemptState(prepared)).attempt?.question).toMatchObject({ id: free.id, prompt: "Compare $x^2$ and $y$.\nExplain your reasoning." });
  const { attemptId: later } = await createAttempt({ questionSetId: id });
  expect(loadAttemptContext(later).order).toEqual(["free", "fill", "choice"]);
  expect(loadAttemptContext(started).questions.map(({ id }) => id)).toEqual(["choice", "fill", "free", "removed"]);
  expect((await navigateAttempt(started, 3)).attempt?.question).toMatchObject({ id: removed.id, prompt: removed.prompt });
  expect((await getAttemptState(completed)).result).toEqual(originalReport);

  db.update(attemptAnswers).set({ answerJson: JSON.stringify({ type: free.type, response: "My explanation" }) })
    .where(and(eq(attemptAnswers.attemptId, started), eq(attemptAnswers.questionId, removed.id))).run();
  // Supply the original source and grade the attempt after publication.
  const sourcePath = manuscriptPath(id);
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  writeEncryptedFile(sourcePath, Buffer.from("%PDF-1.4 source"), "manuscript");
  setOpenRouterTransportForTests(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const prompt = body.messages[0].content[0].text;
    expect(prompt).toContain("Old rule");
    expect(prompt).toContain(removed.prompt);
    expect(prompt).not.toContain("New rule");
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      grades: [{ questionId: removed.id, feedback: "Graded with the old rubric", criteria: [
        { criterionIndex: 0, pointsAwarded: 60, justification: "Some detail", evidence: ["My explanation"] },
      ] }],
    }) } }] });
  });
  await submitAttempt(started, "manual");
  const graded = await ensureGraded(started, "fixture-key");
  expect(graded.questions.find(({ questionId }) => questionId === choice.id)).toMatchObject({
    score: 100, correctOptionId: "a",
  });
  expect(graded.questions.find(({ questionId }) => questionId === removed.id)).toMatchObject({
    score: 60, feedback: "Graded with the old rubric",
  });
  expect(await buildAnswerCsv(owner.id, [id])).toContain("Original correct choice");
});

it("preserves the version when a proctored exam starts before the first question loads", async () => {
  const id = "proctored-editor-set";
  seedSet(id);
  const { attemptId } = await createAttempt({ questionSetId: id });
  const now = new Date().toISOString();
  db.insert(studyTemplates).values({
    id: "exam-template", ownerUserId: owner.id, name: "Exam", configJson: "{}", createdAt: now, updatedAt: now,
  }).run();
  db.insert(conferenceSubmissions).values({
    id: "exam-submission", templateId: "exam-template", administratorUserId: owner.id,
    questionSetId: id, attemptId, paperName: "source.pdf", contributions: "", requireSeb: true,
    setupEndsAt: Date.now() + 60_000, createdAt: now, updatedAt: now,
  }).run();
  expect((await updateProctoring(attemptId, "continue")).started).toBe(true);
  expect((await publish(id, { expectedRevision: 0, questions: [{ id: free.id }] })).status).toBe(200);
  expect((await getAttemptState(attemptId)).attempt?.question.id).toBe(choice.id);
  const archived = db.select().from(questionSetRevisions).where(eq(questionSetRevisions.questionSetId, id)).all();
  expect(archived.map(({ revision }) => revision)).toEqual([0]);
});

it("checks ownership, validates edits, and rejects stale saves", async () => {
  const id = "validate-editor-set";
  seedSet(id);
  const request = { expectedRevision: 0, questions: [{ id: free.id }] };
  expect((await publish(id, request, other.token)).status).toBe(404);
  for (const questions of [
    [],
    [{ id: "unknown" }],
    [{ id: free.id }, { id: free.id }],
    [{ id: choice.id, changes: { ...choice, correctOptionId: "unknown" } }],
    [{ id: fill.id, changes: { type: fill.type, prompt: "Missing marker", choices: fill.choices, keys: ["c"] } }],
    [{ id: free.id, changes: { ...free, rubric: { ...free.rubric, criteria: [{ criterion: "Bad", points: 90, guidance: "Bad total" }] } } }],
  ]) {
    expect((await publish(id, { expectedRevision: 0, questions })).status).toBe(400);
  }
  expect((await getQuestionSetOverview(id, owner.id)).items).toHaveLength(4);
  expect((await publish(id, request)).status).toBe(200);
  expect((await publish(id, { ...request, questions: [{ id: choice.id }] })).status).toBe(409);
  expect((await getQuestionSetOverview(id, owner.id)).items.map(({ questionId }) => questionId)).toEqual([free.id]);
  expect(db.select().from(questionSetRevisions).where(eq(questionSetRevisions.questionSetId, id)).all()).toEqual([]);
});

const manualTable: FixedRubric = {
  summary: "Original manual summary",
  gradingNote: "Grade the comparison.",
  levels: [{ label: "Complete", percent: 100 }, { label: "Developing", percent: 30 }, { label: "Absent", percent: 0 }],
  criteria: [
    { criterion: "Reasoning", description: "Compare the results", points: 100, descriptions: ["Both effects", "One effect", "No effects"] },
  ],
};

async function overviewFree(id: string, questionId = free.id) {
  const overview = await getQuestionSetOverview(id, owner.id);
  const question = overview.items.find((item) => item.questionId === questionId)?.question;
  if (question?.type !== "free_response") throw new Error("Missing test fixture question.");
  return question;
}

it("recovers manual rubrics and round-trips both modes without changing an earlier attempt", async () => {
  const id = "switch-rubrics";
  seedSet(id);
  const oldQuestion = {
    ...free, rubric: compileFixedRubric(manualTable),
    prompt: free.prompt + GRADING_SUMMARY_SEPARATOR + manualTable.summary,
  };
  db.update(questionSets).set({
    configJson: JSON.stringify([{ id: free.blockId, type: "free_response", fixedRubric: manualTable, rubricPrompt: "Original rubric instructions" }]),
    questionsJson: JSON.stringify([oldQuestion]),
  }).where(eq(questionSets.id, id)).run();
  const existing = await overviewFree(id);
  expect(existing.rubricSettings).toEqual({ mode: "manual", manual: manualTable, instructions: "Original rubric instructions" });
  const { attemptId } = await createAttempt({ questionSetId: id });
  await getAttemptState(attemptId);

  const model = { ...free.rubric, summary: "Edited model summary" };
  const features = { manual: manualTable, model, instructions: "Edited rubric instructions" };
  const save = (mode: "manual" | "model", revision: number) =>
    publish(id, { expectedRevision: revision, questions: [{
      id: free.id, changes: { type: free.type, prompt: "Edited question text", rubricSettings: { ...features, mode } },
    }] });
  expect((await save("model", 0)).status).toBe(200);
  const current = await overviewFree(id);
  expect(current).toMatchObject({ prompt: "Edited question text", rubric: model, rubricSettings: { ...features, mode: "model" } });
  expect(toPublicQuestion(current)).not.toHaveProperty("rubricSettings");
  expect(loadAttemptContext(attemptId).currentQuestion).toEqual(oldQuestion);
  const { attemptId: future } = await createAttempt({ questionSetId: id });
  expect(loadAttemptContext(future).currentQuestion).toMatchObject({ rubric: model });

  expect((await save("manual", 1)).status).toBe(200);
  expect(await overviewFree(id)).toMatchObject({
    prompt: "Edited question text" + GRADING_SUMMARY_SEPARATOR + manualTable.summary,
    rubric: compileFixedRubric(manualTable), rubricSettings: { ...features, mode: "manual" },
  });
});

it("uses a generated rubric as the starting manual table and preserves unreviewed older grading rules", async () => {
  expect(manualTableFromRubric(free.rubric).criteria).toEqual([{
    criterion: "Old rule", description: "Old guidance", points: 100, descriptions: ["", "", ""],
  }]);
  const id = "manual-rubric-recovery";
  seedSet(id);
  const legacy = { ...free.rubric, fixed: true, criteria: [{ ...free.rubric.criteria[0], allowedPoints: [0, 20, 100] }] };
  db.update(questionSets).set({ questionsJson: JSON.stringify([{ ...free, rubric: legacy }]) })
    .where(eq(questionSets.id, id)).run();
  const starting = (await overviewFree(id)).rubricSettings!;
  expect(starting.manualNeedsReview).toBe(true);
  const edit = (expectedRevision: number, rubricSettings: unknown) => publish(id, {
    expectedRevision, questions: [{ id: free.id, changes: { type: free.type, prompt: "Adjusted wording", rubricSettings } }],
  });
  expect((await edit(0, starting)).status).toBe(200);
  expect((await overviewFree(id)).rubric).toEqual(legacy);
  expect((await edit(1, { ...starting, mode: "model", model: free.rubric })).status).toBe(200);
  expect((await edit(2, starting)).status).toBe(400);
  expect((await edit(2, { ...starting, manualReviewed: true })).status).toBe(200);
  expect((await overviewFree(id)).rubric).toEqual(compileFixedRubric(starting.manual!));
});

it("generates and validates a rubric draft from the edited question and stored test model without publishing", async () => {
  const id = "generate-existing-rubric";
  seedSet(id);
  const source = manuscriptPath(id);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  writeEncryptedFile(source, Buffer.from("%PDF-1.4 rubric source"), "manuscript");
  const apiKey = "sk-fixture-rubric-owner";
  setOpenRouterTransportForTests(async () => Response.json({
    data: { limit: 5, limit_remaining: 5, expires_at: new Date(Date.now() + 3600_000).toISOString() },
  }));
  await saveOpenRouterCredential(owner.id, apiKey);
  const question = "Edited free-response question.\nExplain the mechanism.";
  const instructions = "Weight the comparison heavily.";
  let requests = 0;
  let points = 100;
  setOpenRouterTransportForTests(async (_url, init) => {
    requests++;
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${apiKey}`);
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe("test/editor");
    expect(body.response_format.json_schema.schema.required).toEqual(["summary", "criteria"]);
    const [prompt, file] = body.messages[0].content;
    expect(JSON.parse(prompt.text.split("\n").at(-1))).toMatchObject({ question, rubricInstructions: instructions });
    expect(file.file.file_data).toContain(Buffer.from("%PDF-1.4 rubric source").toString("base64"));
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      summary: "New draft rubric", criteria: [{ criterion: "Compare", points, guidance: "Describe the difference." }],
    }) } }] });
  });
  function generate(token: string, questionId = free.id, expectedRevision = 0) {
    session.token = token;
    return generateRubric(new Request("http://localhost/rubric", {
      method: "POST", headers, body: JSON.stringify({ expectedRevision, question, instructions }),
    }), { params: Promise.resolve({ id, questionId }) });
  }
  expect((await generate(other.token)).status).toBe(404);
  expect((await generate(owner.token, choice.id)).status).toBe(404);
  expect((await generate(owner.token, free.id, 1)).status).toBe(409);
  expect(requests).toBe(0);
  const response = await generate(owner.token);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toMatchObject({ rubric: { summary: "New draft rubric" } });
  points = 90;
  expect((await generate(owner.token)).status).toBe(400);
  expect(requests).toBe(2);
  expect(await overviewFree(id)).toMatchObject({ prompt: free.prompt, rubric: free.rubric });
});
