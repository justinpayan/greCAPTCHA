import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ token: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => name === "rc_session" && session.token ? { value: session.token } : undefined,
  }),
}));

import { GET as exportAttempt } from "@/app/api/attempts/[id]/export/route";
import { POST as gradeAttempt } from "@/app/api/attempts/[id]/owner-grade/route";
import { POST as regradeAttempt } from "@/app/api/attempts/[id]/regrade/route";
import { GET as loadJob } from "@/app/api/jobs/[id]/route";
import { POST as importAttempt } from "@/app/api/question-sets/[id]/attempt-imports/route";
import { POST as confirmScan } from "@/app/api/question-sets/[id]/attempt-imports/[jobId]/confirm/route";
import { db } from "@/db";
import { attemptAnswers, attempts, jobs, questionSets, users } from "@/db/schema";
import { createAccountSession, registerAccount } from "@/lib/accounts";
import { parseAttemptDocument, type AttemptDocument } from "@/lib/attempt-document";
import { requireOpenAttempt } from "@/lib/attempt-access";
import { createAttempt, getAttemptState, requireAttemptOwner } from "@/lib/attempts";
import { listCreatedTests } from "@/lib/catalog";
import { writeEncryptedFile } from "@/lib/data-encryption";
import { manuscriptPath } from "@/lib/manuscripts";
import { setOpenRouterTransportForTests } from "@/lib/openrouter";
import { saveOpenRouterCredential } from "@/lib/openrouter-credentials";
import { publishQuestionEdits } from "@/lib/question-set-edits";
import type { StoredFillQuestion, StoredFreeResponseQuestion, StoredMultipleChoiceQuestion, StoredQuestion } from "@/lib/quiz";

const choice: StoredMultipleChoiceQuestion = {
  id: "question-choice", type: "multiple_choice", blockId: "choice", warmup: true,
  prompt: "Which approach isolates the variable?",
  options: [{ id: "option-a", label: "Change both conditions" }, { id: "option-b", label: "Compare with a control" }],
  correctOptionId: "option-b", rationale: "Fixture answer key",
};
const fill: StoredFillQuestion = {
  id: "question-fill", type: "fill_blank", blockId: "fill",
  segments: [
    { type: "text", value: "Keep the " }, { type: "blank", blankId: "blank-1" },
    { type: "text", value: " fixed across " }, { type: "blank", blankId: "blank-2" }, { type: "text", value: "." },
  ],
  choices: [{ id: "word-a", label: "control" }, { id: "word-b", label: "runs" }],
  blanks: [
    { id: "blank-1", answer: "control", correctChoiceId: "word-a" },
    { id: "blank-2", answer: "runs", correctChoiceId: "word-b" },
  ],
};
const free: StoredFreeResponseQuestion = {
  id: "question-response", type: "free_response", blockId: "response",
  prompt: "Describe how to compare the outcomes.",
  rubric: { fixed: true, summary: "Fixture rubric", criteria: [
    { criterion: "Comparison", points: 100, guidance: "Fixture grading requirements", allowedPoints: [0, 50, 75, 100] },
  ] },
};
const portableQuestions: StoredQuestion[] = [
  choice, fill, free,
  { ...choice, id: "question-skipped", warmup: false },
  { ...choice, id: "question-timeout", warmup: false },
  { ...choice, id: "question-unanswered", warmup: false },
];

const sampleMarkdown = fs.readFileSync("docs/attempt-json.md", "utf8").replace(/\r\n/g, "\n");
const [ungradedExample, gradedExample] = [...sampleMarkdown.matchAll(/```json\n([\s\S]+?)\n```/g)]
  .map(([, json]) => parseAttemptDocument(JSON.parse(json)));

const ownerKey = "sk-fixture-attempt-owner";
const modelId = "fixture/portable-tests";
const source = Buffer.from("%PDF-1.4 original manuscript");
const formHeaders = { host: "localhost", origin: "http://localhost" };

function pdfBytes() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new Uint8Array(Buffer.from(pdf));
}
const scanBytes = pdfBytes();
const scanText = "Keep the control fixed.\nSecond handwritten line.";
const clearScan = () => ({
  wrongTest: false,
  issue: null as string | null,
  pages: [{ pdfPage: 1, printedPage: 1, printedTotal: 1 }],
  questions: [
    {
      number: 1, printedText: choice.prompt, issue: null as string | null, response: null,
      marks: [{ blankNumber: null, label: "B", printedChoice: choice.options[1].label }],
    },
    {
      number: 2, printedText: "Keep the (1) fixed across (2).", issue: null as string | null, response: null,
      marks: [{ blankNumber: 1, label: "A", printedChoice: fill.choices[0].label }],
    },
    { number: 3, printedText: free.prompt, issue: null as string | null, response: scanText, marks: [] },
  ],
});

type Completion = {
  model: string;
  messages: Array<{ content: Array<{ text?: string; file?: { file_data: string } }> }>;
  plugins: Array<{ pdf: { engine: string } }>;
  response_format: { json_schema: { name: string } };
};

let owner: Awaited<ReturnType<typeof administrator>>;
let other: Awaited<ReturnType<typeof administrator>>;
let setId: string;
let scanSetId: string;
let completions: Completion[];
let scanned: unknown;
let failGrading: boolean;
let failOcrOnce: boolean;
let gradeReply: ((body: Completion) => Response | Promise<Response>) | undefined;

async function administrator(username: string) {
  const account = await registerAccount({ username, password: "fixture password" });
  db.update(users).set({ verifiedEmail: username + "@example.org", mfaSecret: "fixture-factor" })
    .where(eq(users.id, account.id)).run();
  return { id: account.id, token: await createAccountSession(account.id, { mfaVerified: true }) };
}

function seedSet(questions: StoredQuestion[], model = modelId) {
  const id = randomUUID();
  db.insert(questionSets).values({
    id, ownerUserId: owner.id, paperName: "scope.pdf", schemaVersion: 1,
    contributions: "Control experiment", endpoint: "openrouter", modelId: model, pdfEngine: "mistral-ocr",
    apiKeyPayer: "taker", questionsJson: JSON.stringify(questions), configJson: "[]", createdAt: new Date().toISOString(),
  }).run();
  const file = manuscriptPath(id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeEncryptedFile(file, source, "manuscript");
  return id;
}

beforeAll(async () => {
  owner = await administrator("attempt-owner");
  other = await administrator("attempt-other");
  setId = seedSet(portableQuestions);
  scanSetId = seedSet([choice, fill, free]);
  setOpenRouterTransportForTests(async () => Response.json({
    data: { limit: 5, limit_remaining: 5, expires_at: new Date(Date.now() + 3600_000).toISOString() },
  }));
  await saveOpenRouterCredential(owner.id, ownerKey);
});

beforeEach(() => {
  session.token = owner.token;
  completions = [];
  scanned = clearScan();
  failGrading = false;
  failOcrOnce = false;
  gradeReply = undefined;
  setOpenRouterTransportForTests(async (url, init) => {
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${ownerKey}`) {
      return Response.json({ error: { message: "Wrong credential" } }, { status: 401 });
    }
    if (String(url).endsWith("/models")) return Response.json({
      data: [
        { id: modelId, architecture: { input_modalities: ["text", "file"] } },
        { id: "fixture/text-only", architecture: { input_modalities: ["text"] } },
      ],
    });
    if (String(url) !== "https://openrouter.ai/api/v1/chat/completions") throw new Error("Unexpected endpoint");
    const body = JSON.parse(String(init?.body)) as Completion;
    completions.push(body);
    const isScan = body.response_format.json_schema.name === "grecaptcha_scan_transcription";
    if (isScan && failOcrOnce) {
      failOcrOnce = false;
      return Response.json({ error: { message: "Temporary provider failure" } }, { status: 503 });
    }
    if (!isScan && failGrading) return Response.json({ error: { message: "Grader unavailable" } }, { status: 503 });
    if (!isScan && gradeReply) return gradeReply(body);
    const content = isScan ? scanned : {
      grades: [{ questionId: free.id, feedback: "Fixture feedback", criteria: [
        { criterionIndex: 0, pointsAwarded: 75, justification: "A control was described.", evidence: ["control fixed"] },
      ] }],
    };
    return Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
  });
});

const params = <T extends object>(values: T) => ({ params: Promise.resolve(values) });

function upload(document: unknown, id = setId) {
  return importAttempt(new Request("http://localhost/api/question-sets/" + id + "/attempt-imports", {
    method: "POST", headers: { ...formHeaders, "Content-Type": "application/json" }, body: JSON.stringify(document),
  }), params({ id }));
}

function download(id: string) {
  return exportAttempt(new Request("http://localhost/api/attempts/" + id + "/export"), params({ id }));
}

function scan(id = scanSetId) {
  const form = new FormData();
  form.set("file", new File([scanBytes], "completed.pdf", { type: "application/pdf" }));
  form.set("participantLabel", "Scan participant");
  return importAttempt(new Request("http://localhost/api/question-sets/" + id + "/attempt-imports", {
    method: "POST", headers: formHeaders, body: form,
  }), params({ id }));
}

function confirm(jobId: string, answers: unknown, id = scanSetId) {
  return confirmScan(new Request("http://localhost/review", {
    method: "POST", headers: { ...formHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ answers }),
  }), params({ id, jobId }));
}

function grade(id: string) {
  return gradeAttempt(new Request("http://localhost/grade", { method: "POST", headers: formHeaders }), params({ id }));
}

function regrade(id: string) {
  return regradeAttempt(new Request("http://localhost/regrade", { method: "POST", headers: formHeaders }), params({ id }));
}

function jobResponse(id: string) {
  return loadJob(new Request("http://localhost/api/jobs/" + id), params({ id }));
}

async function finished(id: string) {
  return vi.waitFor(async () => {
    const response = await jobResponse(id);
    expect(response.status).toBe(200);
    const { job } = await response.json();
    expect(["completed", "failed"]).toContain(job.status);
    return job;
  }, { timeout: 8000, interval: 30 });
}

function storedAttempt(id: string) {
  return db.select().from(attempts).where(eq(attempts.id, id)).get()!;
}

function gradingJobs(id: string) {
  return db.select().from(jobs).where(and(eq(jobs.type, "grading"), eq(jobs.attemptId, id))).all();
}

it("round-trips graded and ungraded files and keeps active snapshots ungraded", async () => {
  const reversed = { ...ungradedExample, participantLabel: "Élève 012", answers: [...ungradedExample.answers].reverse() };
  const imported = await upload(reversed);
  expect(imported.status).toBe(201);
  const { attemptId } = await imported.json();
  expect(storedAttempt(attemptId)).toMatchObject({
    imported: true, status: "submitted", takerUserId: null, linkEnabled: false, score: null,
  });
  expect(gradingJobs(attemptId)).toEqual([]);
  const attachment = await download(attemptId);
  expect(attachment.headers.get("content-disposition")).toContain(".attempt.json");
  expect(await attachment.json()).toEqual({
    ...reversed, answers: reversed.answers.map((answer) => answer.disposition === "unanswered"
      ? { ...answer, disposition: "skipped" } : answer),
  });
  const listed = (await listCreatedTests(owner.id)).find((entry) => entry.id === setId);
  expect(listed?.attempts).toContainEqual(expect.objectContaining({ id: attemptId, answeredCount: 3, takerUsername: "Élève 012" }));

  const graded = await upload(gradedExample);
  expect(graded.status).toBe(201);
  const gradedId = (await graded.json()).attemptId;
  expect(gradedId).not.toBe(attemptId);
  expect(await (await download(gradedId)).json()).toEqual(gradedExample);
  const { result } = await getAttemptState(gradedId);
  expect(result?.overallScore).toBe(25);
  expect(result?.questions.find((answer) => answer.questionId === free.id)).toMatchObject({
    score: 75, criterionGrades: [{ awarded: 75, spans: [{ start: 0, end: 23 }] }],
  });
  expect(completions).toEqual([]);

  const active = await createAttempt({ questionSetId: setId, ownerUserId: owner.id });
  db.insert(attemptAnswers).values({
    id: randomUUID(), attemptId: active.attemptId, questionId: free.id, questionType: free.type,
    blockName: "Response", startedAt: new Date().toISOString(),
    answerJson: JSON.stringify({ type: "free_response", response: "Active\n draft " }),
  }).run();
  expect(await (await download(active.attemptId)).json()).toMatchObject({
    status: "ungraded", answers: expect.arrayContaining([
      { questionId: free.id, answer: { type: "free_response", response: "Active\n draft " }, disposition: "answered" },
      { questionId: fill.id, answer: null, disposition: "unanswered" },
    ]),
  });
  expect(storedAttempt(active.attemptId).status).toBe("active");
});

it("checks ownership and leaves unlabeled imported grades unassigned on report access", async () => {
  const { participantLabel: _label, ...unlabeled } = gradedExample;
  const { attemptId } = await (await upload(unlabeled)).json();
  await requireAttemptOwner(attemptId, owner.id);
  await requireOpenAttempt(attemptId, { claim: true });
  expect(storedAttempt(attemptId)).toMatchObject({ takerUserId: null, takerUsername: null });
  session.token = other.token;
  expect((await download(attemptId)).status).toBe(404);
  expect((await upload(gradedExample)).status).toBe(404);
  expect((await scan()).status).toBe(404);
  expect((await grade(attemptId)).status).toBe(404);
  await expect(requireOpenAttempt(attemptId, { claim: true })).rejects.toThrow(/not active/);
});

it.each([
  ["duplicate IDs", (d: AttemptDocument) => { d.answers[1] = d.answers[0]; }, "more than once"],
  ["unknown IDs", (d: AttemptDocument) => { d.answers[1].questionId = "other"; }, "target test"],
  ["missing IDs", (d: AttemptDocument) => { d.answers.pop(); }, "every question"],
  ["invalid option", (d: AttemptDocument) => { d.answers[0].answer = { type: "multiple_choice", optionId: "other" }; }, "selected option"],
  ["invalid blank choice", (d: AttemptDocument) => { d.answers[1].answer = { type: "fill_blank", selections: { "blank-1": "other" } }; }, "blank ID or selected choice"],
  ["wrong shape", (d: AttemptDocument) => { d.answers[0].answer = { type: "free_response", response: "Other" }; }, "answer type"],
  ["objective grade", (d: AttemptDocument) => { d.answers[0].grade!.score = 88; }, "scoring rules"],
  ["fixed rubric level", (d: AttemptDocument) => { d.answers[2].grade!.criteria![0].awarded = 70; }, "rubric level"],
  ["inconsistent points", (d: AttemptDocument) => { d.answers[2].grade!.score = 99; }, "add up"],
  ["out-of-bounds evidence", (d: AttemptDocument) => { d.answers[2].grade!.criteria![0].spans[0].end = 10_000; }, "outside the response"],
] as const)("rejects %s without saving an attempt", async (_name, modify, error) => {
  const document = structuredClone(gradedExample);
  modify(document);
  const before = db.select().from(attempts).all().length;
  const response = await upload(document);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: expect.stringContaining(error) });
  expect(db.select().from(attempts).all()).toHaveLength(before);
});

it("retries OCR with native PDF input and grades only on request, using the original manuscript", async () => {
  failOcrOnce = true;
  const response = await scan();
  expect(response.status).toBe(202);
  const { jobId } = await response.json();
  const job = await finished(jobId);
  expect(job.status).toBe("completed");
  const { attemptId } = job.result;
  const record = db.select().from(jobs).where(eq(jobs.id, jobId)).get()!;
  expect(record.runCount).toBe(2);
  expect(fs.existsSync(JSON.parse(record.payloadJson).filePath)).toBe(false);
  expect(completions).toHaveLength(2);
  const transcription = completions[1];
  expect(transcription.model).toBe(modelId);
  expect(transcription.plugins[0].pdf.engine).toBe("native");
  const [prompt, file] = transcription.messages[0].content;
  expect(prompt.text).toContain(choice.prompt);
  expect(prompt.text).not.toMatch(/Fixture answer key|Fixture grading requirements|correctOptionId|correctChoiceId/);
  expect(file.file?.file_data).toBe(`data:application/pdf;base64,${Buffer.from(scanBytes).toString("base64")}`);
  expect(storedAttempt(attemptId)).toMatchObject({ status: "submitted", takerUsername: "Scan participant", takerUserId: null });
  expect(gradingJobs(attemptId)).toEqual([]);
  const exported = await (await download(attemptId)).json();
  expect(exported.answers).toEqual([
    { questionId: choice.id, disposition: "answered", answer: { type: choice.type, optionId: "option-b" } },
    { questionId: fill.id, disposition: "answered", answer: { type: fill.type, selections: { "blank-1": "word-a" } } },
    { questionId: free.id, disposition: "answered", answer: { type: free.type, response: scanText } },
  ]);
  expect(await (await confirm(jobId, [])).json()).toEqual({ attemptId });
  expect(db.select().from(attempts).where(eq(attempts.questionSetId, scanSetId)).all()).toHaveLength(1);

  failGrading = true;
  const gradeResponse = await grade(attemptId);
  expect(gradeResponse.status).toBe(202);
  const firstGrade = await finished((await gradeResponse.json()).jobId);
  expect(firstGrade.status).toBe("failed");
  expect(storedAttempt(attemptId).status).toBe("submitted");
  failGrading = false;
  const successful = await finished((await (await grade(attemptId)).json()).jobId);
  expect(successful.status).toBe("completed");
  expect(successful.result.overallScore).toBe(62.5);
  expect(successful.result.questions[2]).toMatchObject({ durationMs: null, firstInteractionMs: null, response: scanText });
  const grading = completions.at(-1)!;
  expect(grading.model).toBe(modelId);
  expect(grading.plugins[0].pdf.engine).toBe("mistral-ocr");
  expect(grading.messages[0].content[0].text).toContain(JSON.stringify(scanText));
  expect(grading.messages[0].content[1].file?.file_data).toBe(`data:application/pdf;base64,${source.toString("base64")}`);
  expect((await grade(attemptId)).status).toBe(200);
});

it("keeps ambiguous marks and incomplete pages in owner-only review and saves once on confirmation", async () => {
  const incomplete = clearScan();
  incomplete.pages[0].printedTotal = 2;
  incomplete.questions[0].marks[0].printedChoice = "Incorrect printed mapping";
  incomplete.questions[1].issue = "Second blank is hard to read.";
  incomplete.questions.pop();
  scanned = incomplete;
  const { jobId } = await (await scan()).json();
  const job = await finished(jobId);
  expect(job.result.review.issues).toEqual(expect.arrayContaining([
    expect.stringContaining("missing"), expect.stringContaining("could not be verified"),
    expect.stringContaining("hard to read"), expect.stringContaining("could not be found"),
  ]));
  const record = db.select().from(jobs).where(eq(jobs.id, jobId)).get()!;
  expect(fs.existsSync(JSON.parse(record.payloadJson).filePath)).toBe(false);
  expect(storedAttempt(record.attemptId!)).toBeUndefined();
  const document = job.result.review.document as AttemptDocument;
  expect(document.answers[0].answer).toBeNull();
  session.token = other.token;
  expect((await jobResponse(jobId)).status).toBe(404);
  expect((await confirm(jobId, document.answers)).status).toBe(404);
  session.token = owner.token;
  expect((await confirm(jobId, document.answers, setId)).status).toBe(404);

  document.answers[2] = { questionId: free.id, disposition: "answered", answer: { type: free.type, response: "Manual\ncorrection" } };
  const responses = await Promise.all([confirm(jobId, document.answers), confirm(jobId, document.answers)]);
  expect(responses.map(({ status }) => status)).toEqual([200, 200]);
  for (const response of responses) expect(await response.json()).toEqual({ attemptId: record.attemptId });
  expect(storedAttempt(record.attemptId!)).toMatchObject({ status: "submitted", score: null });
  expect(gradingJobs(record.attemptId!)).toEqual([]);
  expect(completions).toHaveLength(1);
  expect((await (await download(record.attemptId!)).json()).answers[2]).toEqual(document.answers[2]);
});

it("rejects a wrong-test scan and a model without native PDF support and removes each upload", async () => {
  const wrong = clearScan();
  wrong.questions.forEach((question) => { question.printedText = "Name three kinds of igneous rocks."; });
  scanned = wrong;
  const wrongJob = (await (await scan()).json()).jobId;
  expect(await finished(wrongJob)).toMatchObject({ status: "failed", error: expect.stringContaining("different test") });
  expect(completions).toHaveLength(1);
  const unsupported = seedSet([choice, fill, free], "fixture/text-only");
  const noPdfJob = (await (await scan(unsupported)).json()).jobId;
  expect(await finished(noPdfJob)).toMatchObject({ status: "failed", error: expect.stringContaining("native PDF") });
  expect(completions).toHaveLength(1);
  for (const id of [wrongJob, noPdfJob]) {
    const record = db.select().from(jobs).where(eq(jobs.id, id)).get()!;
    expect(record.runCount).toBe(1);
    expect(storedAttempt(record.attemptId!)).toBeUndefined();
    expect(fs.existsSync(JSON.parse(record.payloadJson).filePath)).toBe(false);
  }
});

it("only lets the owner regrade, and replaces the report and marks together after every block succeeds", async () => {
  const second = { ...free, id: "question-second", blockId: "second-block" };
  const target = seedSet([free, second]);
  const firstAnswer = gradedExample.answers[2];
  const document = { ...gradedExample, answers: [firstAnswer, { ...firstAnswer, questionId: second.id }] };
  const { attemptId } = await (await upload(document, target)).json();
  const original = storedAttempt(attemptId);
  session.token = other.token;
  expect((await regrade(attemptId)).status).toBe(404);
  session.token = owner.token;
  const { attemptId: activeId } = await createAttempt({ questionSetId: target, ownerUserId: owner.id });
  expect((await regrade(activeId)).status).toBe(409);

  function newGrade(questionId: string) {
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      grades: [{ questionId, feedback: "New feedback", criteria: [
        { criterionIndex: 0, pointsAwarded: 100, justification: "A control was described.", evidence: ["control fixed"] },
      ] }],
    }) } }] });
  }
  const questionIn = (body: Completion) => body.messages[0].content[0].text?.includes(second.id) ? second.id : free.id;
  gradeReply = (body) => questionIn(body) === second.id
    ? Response.json({ error: { message: "Second block failed" } }, { status: 503 })
    : newGrade(free.id);
  const rejected = await regrade(attemptId);
  expect(rejected.status).toBe(202);
  expect(await finished((await rejected.json()).jobId)).toMatchObject({ status: "failed", error: "Second block failed" });
  expect(completions).toHaveLength(6);
  expect(storedAttempt(attemptId)).toEqual(original);
  expect(await (await download(attemptId)).json()).toEqual(document);

  let release!: () => void;
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  gradeReply = async (body) => {
    await proceed;
    return newGrade(questionIn(body));
  };
  const restarted = await regrade(attemptId);
  const { jobId } = await restarted.json();
  try {
    expect(restarted.status).toBe(202);
    expect(await (await regrade(attemptId)).json()).toMatchObject({ jobId });
    expect((await getAttemptState(attemptId)).result?.overallScore).toBe(75);
  } finally {
    release();
  }
  expect(await finished(jobId)).toMatchObject({ status: "completed", result: { overallScore: 100 } });
  expect(storedAttempt(attemptId)).toMatchObject({ status: "graded", score: 100, completedAt: original.completedAt });
  const updated = await (await download(attemptId)).json();
  expect(updated.answers.map(({ grade: _grade, ...answer }: AttemptDocument["answers"][number]) => answer))
    .toEqual(document.answers.map(({ grade: _grade, ...answer }) => answer));
  expect(updated.answers.map(({ grade }: AttemptDocument["answers"][number]) => grade?.feedback))
    .toEqual(["New feedback", "New feedback"]);
  expect(gradingJobs(attemptId)).toHaveLength(2);
});

it("exports the original questions after editing and rejects a pending scan review for an older version", async () => {
  const target = seedSet([choice, fill, free]);
  const document = { ...gradedExample, answers: gradedExample.answers.slice(0, 3) };
  const imported = await upload(document, target);
  expect(imported.status).toBe(201);
  const { attemptId } = await imported.json();
  const needsReview = clearScan();
  needsReview.questions[2].issue = "Check handwriting.";
  scanned = needsReview;
  const { jobId } = await (await scan(target)).json();
  const job = await finished(jobId);
  expect(job.result.review.issues).toEqual(["Question 3. Check handwriting."]);

  publishQuestionEdits(target, owner.id, { expectedRevision: 0, questions: [{ id: free.id }] });
  expect(await (await download(attemptId)).json()).toEqual(document);
  expect((await upload(document, target)).status).toBe(400);
  const response = await confirm(jobId, job.result.review.document.answers, target);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: expect.stringContaining("changed during scan import") });
});
