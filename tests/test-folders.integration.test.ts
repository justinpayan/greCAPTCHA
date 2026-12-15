import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { strToU8, unzipSync, zipSync } from "fflate";
import { expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ id: "", username: "" }));
vi.mock("@/lib/session", () => ({ requireTestAdministrator: async () => session }));
vi.mock("next/headers", () => ({ cookies: async () => new Map([["rc_session", { value: "fixture" }]]) }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/navigation")>(),
  useRouter: () => ({ replace: vi.fn() }),
}));
vi.mock("@/lib/question-pdf-renderer", () => ({
  renderQuestionPdfs: async (ids: string[]) => ids.map((id) => new TextEncoder().encode(pdf(id))),
  renderPrintPdfs: async (paths: string[]) => paths.map((path) => new TextEncoder().encode(pdf(path))),
}));
const repoDownload = vi.hoisted(() => vi.fn());
vi.mock("@/lib/repo-link", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/repo-link")>(),
  fetchRepoArchive: repoDownload,
}));

import { POST as exportQuestions } from "@/app/api/export/questions/route";
import { POST as uploadReport } from "@/app/api/question-sets/route";
import FolderRubricPage from "@/app/test-folders/[id]/rubric/page";
import { DELETE as deleteFolder, GET as getFolder, POST as updateFolder } from "@/app/api/test-folders/[id]/route";
import { GET as downloadGradeReports } from "@/app/api/test-folders/[id]/grade-reports/route";
import { PrintableQuestionSet } from "@/components/printable-question-set";
import { db } from "@/db";
import { attempts, folderQuestionRubrics, jobs, questionSets, testFolders } from "@/db/schema";
import { registerAccount } from "@/lib/accounts";
import { exportPortableAttempt, ownedImportSet, savePortableAttempt } from "@/lib/attempt-portability";
import { getQuestionSetOverview, listCreatedTests } from "@/lib/catalog";
import { enqueueGenerationJob, getOwnedJob, retryOwnedJob } from "@/lib/jobs";
import { readManuscript } from "@/lib/manuscripts";
import { parseBundle } from "@/lib/code-bundle";
import { ownedTestFolder } from "@/lib/test-folders";
import { setOpenRouterTransportForTests } from "@/lib/openrouter";
import { saveOpenRouterCredential } from "@/lib/openrouter-credentials";
import { questionPdfFilenames } from "@/lib/question-pdf-filenames";
import { testCode } from "@/lib/test-code";
import type { AssessmentResult, FixedRubric, QuestionBlockConfig, StoredQuestion } from "@/lib/quiz";

const headers = { host: "localhost", origin: "http://localhost" };
const model = "fixture/folder";
const manual: FixedRubric = {
  summary: "Original manual rubric",
  gradingNote: "",
  levels: [{ label: "Full", percent: 100 }, { label: "None", percent: 0 }],
  criteria: [{ criterion: "Evidence", points: 100, description: "Cite evidence.", descriptions: ["Full", "None"] }],
};
const blocks: QuestionBlockConfig[] = [
  { id: "manual", name: "Evidence", type: "fixed_free_response", count: 1, candidatePoolSize: 1,
    warmup: false, prompt: "What evidence supports the claim?", rubricPrompt: "", fixedRubric: manual },
  { id: "model", name: "Limits", type: "fixed_free_response", count: 1, candidatePoolSize: 1,
    warmup: false, prompt: "Describe a limitation.", rubricPrompt: "Initial model rubric" },
];

function pdf(tag: string) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
  ];
  let contents = `%PDF-1.4\n% fixture:${tag}\n`;
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(contents);
    contents += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(contents);
  contents += `xref\n0 4\n0000000000 65535 f \n${offsets.map((offset) =>
    `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return contents;
}

it("runs a class folder through late reports, repeated scan imports and both rubric modes", async () => {
  const owner = await registerAccount({ username: "folder-owner", password: "fixture password" });
  Object.assign(session, { id: owner.id, username: "folder-owner" });
  const key = "sk-fixture-folder-owner";
  const headings = new Map<string, { title: string | null; code: string | null }>();
  let preventGrading = false;
  let regenerationCalls = 0;
  setOpenRouterTransportForTests(async (target, init) => {
    if (String(target).endsWith("/key")) return Response.json({
      data: { limit: 10, limit_remaining: 10, expires_at: "2099-01-01T00:00:00Z" },
    });
    if (String(target).endsWith("/models")) return Response.json({
      data: [{ id: model, architecture: { input_modalities: ["text", "file"] } }],
    });
    const body = JSON.parse(String(init?.body));
    const schema = body.response_format.json_schema.name;
    const parts = body.messages.flatMap((message: { content: unknown }) =>
      Array.isArray(message.content) ? message.content : []);
    const prompt: string = parts.findLast((part: { text?: string }) => typeof part.text === "string").text;
    const data = parts.find((part: { file?: unknown }) => part.file)?.file.file_data;
    const tag = data && /% fixture:([^\n]+)/.exec(Buffer.from(data.split(",").at(-1), "base64").toString())?.[1];
    const modelRubric = (summary: string) => ({
      summary, criteria: [{ criterion: "Limitation", points: 100, guidance: "Explain." }],
    });
    let reply: unknown;
    if (schema === "research_captcha_free_response_rubric") {
      reply = modelRubric(`Original for ${tag}`);
    } else if (schema === "research_captcha_question_rubric") {
      regenerationCalls++;
      reply = modelRubric(`Updated for ${tag}`);
    } else if (schema === "grecaptcha_printed_test_heading") {
      reply = headings.get(tag);
    } else if (schema === "grecaptcha_scan_transcription") {
      const expected = JSON.parse(prompt.split("Expected printed questions for comparison:\n")[1]);
      reply = {
        wrongTest: false, issue: null, pages: [{ pdfPage: 1, printedPage: 1, printedTotal: 1 }],
        questions: expected.map(({ number, prompt: printedText }: { number: number; prompt: string }) => ({
          number, printedText, issue: null, response: "I explain the evidence and limitation.", marks: [],
        })),
      };
    } else if (schema === "research_captcha_free_response_grades") {
      if (preventGrading && tag === "report-0") {
        return Response.json({ error: { message: "Temporary grading failure" } }, { status: 503 });
      }
      const items = JSON.parse(prompt.split("Questions, rubrics, and responses:\n")[1]);
      reply = {
        grades: items.map(({ questionId, rubric }: { questionId: string; rubric: FixedRubric }) => ({
          questionId, feedback: "Graded.",
          criteria: rubric.criteria.map(({ points }, criterionIndex) => ({
            criterionIndex, pointsAwarded: points, justification: "Supported.", evidence: [],
          })),
        })),
      };
    } else {
      throw new Error(`Unexpected model schema ${schema}`);
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] });
  });
  await saveOpenRouterCredential(owner.id, key);

  const id = randomUUID();
  const context = { params: Promise.resolve({ id }) };
  const folderUrl = `http://localhost/api/test-folders/${id}`;
  function action(data: object) {
    return updateFolder(new Request(folderUrl, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(data),
    }), context);
  }
  async function addReport(index: number, initial = false, folderId = id, inputKey = randomUUID()) {
    const form = new FormData();
    form.set("folderId", folderId);
    form.set("inputKey", inputKey);
    const name = index < 2 ? "Final Report.pdf" : `Report ${index}.pdf`;
    form.set("paper", new File([pdf(`report-${index}`)], name, { type: "application/pdf" }));
    if (initial) {
      form.set("folderName", "Class reports");
      form.set("pdfEngine", "native");
      form.set("modelId", model);
      form.set("blocks", JSON.stringify(blocks));
    }
    const response = await uploadReport(new Request("http://localhost/api/question-sets", {
      method: "POST", headers, body: form,
    }));
    const data = await response.json();
    expect(response.status, data.error).toBe(202);
    return data.jobId as string;
  }
  async function addScan(tag: string, name: string, heading: { title: string | null; code: string | null }) {
    headings.set(tag, heading);
    const form = new FormData();
    form.set("file", new File([pdf(tag)], name, { type: "application/pdf" }));
    const response = await updateFolder(new Request(folderUrl, { method: "POST", headers, body: form }), context);
    const data = await response.json();
    expect(response.status, data.error).toBe(202);
    return data.jobId as string;
  }
  async function getResult(jobId: string) {
    await expect.poll(async () => (await getOwnedJob(jobId, owner.id)).status, { timeout: 15_000 }).toBe("completed");
    return (await getOwnedJob(jobId, owner.id)).result;
  }
  const folderJobs = () => db.select().from(jobs).where(eq(jobs.folderId, id)).all();
  const children = () => db.select().from(questionSets).where(eq(questionSets.folderId, id)).all();
  const firstKey = randomUUID();
  const firstJob = await addReport(0, true, id, firstKey);
  expect(await addReport(0, false, id, firstKey)).toBe(firstJob);
  const secondJob = await addReport(1);
  for (let index = 2; index < 60; index++) await addReport(index);
  await expect.poll(() => children().length, { timeout: 15_000 }).toBe(60);
  const lateJobs = [await addReport(60), await addReport(61)];
  const [first, second, late, last] = await Promise.all([firstJob, secondJob, ...lateJobs].map(getResult));
  const catalog = await listCreatedTests(owner.id);
  expect(catalog).toHaveLength(1);
  const reports = catalog[0].children!;
  expect(reports).toHaveLength(62);
  const exported = await exportQuestions(new Request("http://localhost/api/export/questions", {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ format: "zip", ids: reports.map((report) => report.id) }),
  }));
  expect(exported.status).toBe(200);
  expect(Object.keys(unzipSync(new Uint8Array(await exported.arrayBuffer())))).toHaveLength(62);
  const overviews = await Promise.all(children().map(({ id }) => getQuestionSetOverview(id, owner.id)));
  expect(new Set(questionPdfFilenames(overviews, false)).size).toBe(62);
  const overview = overviews.find(({ id }) => id === first.questionSetId)!;
  expect(renderToStaticMarkup(createElement(PrintableQuestionSet, { overview, withKey: false })))
    .toContain(testCode(first.questionSetId));
  const originalQuestions = JSON.stringify(overview.items.map(({ question }) => question));

  const firstHeading = { title: "Final Report", code: testCode(first.questionSetId) };
  const firstScan = await addScan("scan-first", "random name.pdf", firstHeading);
  const saved = await getResult(firstScan);
  expect(await addScan("scan-first", "renamed copy.pdf", firstHeading)).toBe(firstScan);
  const ambiguous = await addScan("scan-second", "unlabelled.pdf", { title: "Final Report", code: null });
  expect((await getResult(ambiguous)).matchReview).toBeTruthy();
  const conflicting = await addScan("conflict", "conflict.pdf", {
    title: "Report 60", code: testCode(first.questionSetId),
  });
  expect((await getResult(conflicting)).matchReview).toBeTruthy();
  const activity = await getFolder(new Request(folderUrl), context);
  expect(activity.ok).toBe(true);
  expect((await activity.json()).jobs).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: conflicting, name: "conflict.pdf", matchReview: true }),
    expect.objectContaining({ id: firstScan, name: "random name.pdf", matchReview: false, status: "completed" }),
  ]));
  expect((await action({ action: "match", jobId: ambiguous, questionSetId: second.questionSetId })).ok).toBe(true);
  const secondSaved = await getResult(ambiguous);
  expect(db.select().from(attempts).where(eq(attempts.id, secondSaved.attemptId)).get()?.questionSetId).toBe(second.questionSetId);
  const scans = [];
  for (let index = 59; index >= 2; index--) {
    scans.push(await addScan(`scan-${index}`, `Batch ${index * 7}.pdf`, { title: `Report ${index}`, code: null }));
  }
  await Promise.all(scans.map(getResult));
  expect((await action({ action: "grade", version: 0, regrade: false })).status).toBe(202);
  await expect.poll(() => folderJobs().filter((job) => job.type === "grading" && job.status === "completed").length,
    { timeout: 15_000 }).toBe(60);
  const originalResult = db.select().from(attempts).where(eq(attempts.id, saved.attemptId)).get()!.gradingJson;

  const lateScan = await addScan("scan-late", "another file.pdf", { title: "Report 60", code: null });
  const lateSaved = await getResult(lateScan);
  const lastScan = await getResult(await addScan("scan-last", "delayed.pdf", { title: null, code: testCode(last.questionSetId) }));
  expect(db.select().from(attempts).where(eq(attempts.id, lastScan.attemptId)).get()?.status).toBe("submitted");
  const importedLate = db.select().from(attempts).where(eq(attempts.id, lateSaved.attemptId)).get()!;
  expect(importedLate.questionSetId).toBe(late.questionSetId);
  expect(importedLate.status).toBe("submitted");
  const edit = await action({
    action: "saveRubrics", version: 0, edits: [
      { id: "manual", fixedRubric: { ...manual, summary: "Updated shared rubric" } },
      { id: "model", rubricPrompt: "Use a report-specific limitation." },
    ],
  });
  expect(edit.status, await edit.text()).toBe(200);
  await expect.poll(() => folderJobs().filter((job) => job.type === "folder_rubric" && job.status === "completed").length,
    { timeout: 15_000 }).toBe(62);
  expect(regenerationCalls).toBe(62);

  preventGrading = true;
  expect((await action({ action: "grade", version: 1, regrade: true })).status).toBe(202);
  await expect.poll(() => folderJobs().filter((job) => job.type === "grading" && job.status === "failed").length,
    { timeout: 10_000 }).toBe(1);
  const firstCurrent = db.select().from(attempts).where(eq(attempts.id, saved.attemptId)).get()!;
  expect(firstCurrent.gradingJson).toBe(originalResult);
  await expect.poll(() => folderJobs().filter((job) => job.type === "grading" && job.status === "completed").length,
    { timeout: 15_000 }).toBe(121);
  const summaries = [secondSaved.attemptId, lateSaved.attemptId].map((attemptId) => {
    const row = db.select().from(attempts).where(eq(attempts.id, attemptId)).get()!;
    const result = JSON.parse(row.gradingJson!) as AssessmentResult;
    return result.questions.flatMap((question) => question.type === "free_response" ? [question.rubric.summary] : []);
  });
  expect(summaries).toEqual([
    ["Updated shared rubric", "Updated for report-1"],
    ["Updated shared rubric", "Updated for report-60"],
  ]);
  const portable = exportPortableAttempt(lateSaved.attemptId, owner.id);
  expect(portable.answers.every(({ grade }) => grade?.folderRubricVersion === 1)).toBe(true);
  const portableCopy = savePortableAttempt(ownedImportSet(late.questionSetId, owner.id), portable);
  expect(db.select().from(attempts).where(eq(attempts.id, portableCopy.attemptId)).get()?.status).toBe("graded");
  const gradeReportUrl = `${folderUrl}/grade-reports`;
  const gradeReports = await downloadGradeReports(new Request(gradeReportUrl), context);
  expect(gradeReports.status).toBe(200);
  expect(gradeReports.headers.get("Content-Disposition")).toContain("Class%20reports_grade_reports.zip");
  const gradeFiles = unzipSync(new Uint8Array(await gradeReports.arrayBuffer()));
  expect(Object.keys(gradeFiles)).toHaveLength(63);
  expect(gradeFiles["Report 60_report.pdf"]).toBeDefined();
  expect(gradeFiles["Report 60 (2)_report.pdf"]).toBeDefined();
  expect(regenerationCalls).toBe(62);
  preventGrading = false;
  const failed = folderJobs().find((job) => job.type === "grading" && job.status === "failed")!;
  await retryOwnedJob(failed.id, owner.id);
  await getResult(failed.id);
  expect(db.select().from(attempts).where(eq(attempts.id, saved.attemptId)).get()?.gradingJson).not.toBe(originalResult);
  const current = await getQuestionSetOverview(first.questionSetId, owner.id);
  expect(JSON.stringify(current.items.map(({ question }) => question))).toBe(originalQuestions);
  expect((JSON.parse(children()[0].questionsJson) as StoredQuestion[]).length).toBe(2);

  const other = await registerAccount({ username: "folder-other", password: "fixture password" });
  Object.assign(session, { id: other.id, username: "folder-other" });
  expect((await action({ action: "grade", version: 1, regrade: true })).ok).toBe(false);
  expect((await downloadGradeReports(new Request(gradeReportUrl), context)).status).toBe(404);
  Object.assign(session, { id: owner.id, username: "folder-owner" });
  expect((await deleteFolder(new Request(folderUrl, { method: "DELETE", headers }), context)).ok).toBe(true);
  expect(db.select().from(testFolders).all()).toEqual([]);
  expect(children()).toEqual([]);
  expect(folderJobs()).toEqual([]);
  expect(db.select().from(folderQuestionRubrics).all()).toEqual([]);
});

it("reserves the 10,000th saved-test slot for only one concurrent report", async () => {
  const owner = await registerAccount({ username: "folder-quota", password: "fixture password" });
  await saveOpenRouterCredential(owner.id, "sk-fixture-folder-quota");
  const folderId = randomUUID();
  const createdAt = new Date().toISOString();
  const setup = {
    credentialOwnerUserId: owner.id, materialKind: "pdf", modelId: model, pdfEngine: "native",
    apiKeyPayer: "creator", materialUploader: "creator", randomize: false,
    contributions: "", overallTimeLimitSeconds: null, blocks,
  } as const;
  db.transaction((tx) => {
    tx.insert(testFolders).values({ id: folderId, ownerUserId: owner.id, name: "Quota", setupJson: JSON.stringify(setup), createdAt }).run();
    for (let index = 0; index < 9_999; index++) {
      tx.insert(questionSets).values({
        id: randomUUID(), ownerUserId: owner.id, contributions: "", paperName: "other.pdf",
        modelId: model, pdfEngine: "native", configJson: "[]", questionsJson: "[]", createdAt,
      }).run();
    }
  });
  vi.stubEnv("MAX_SETS_PER_ACCOUNT", undefined);
  try {
    const outcomes = await Promise.allSettled(["first", "second"].map((name) => enqueueGenerationJob(
      owner.id, new File([pdf(name)], `${name}.pdf`), { ...setup, setName: name, folderId },
    )));
    const completed = outcomes.filter((outcome) => outcome.status === "fulfilled");
    expect(completed).toHaveLength(1);
    const refused = outcomes.find((outcome) => outcome.status === "rejected");
    expect(refused?.reason).toMatchObject({ message: expect.stringContaining("10000 saved sets") });
    await expect.poll(async () => (await getOwnedJob(completed[0].value.jobId, owner.id)).status).toBe("completed");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("uses a codebase folder for ZIPs, later repositories, scan imports, and regrading", async () => {
  const owner = await registerAccount({ username: "code-folder-owner", password: "fixture password" });
  Object.assign(session, { id: owner.id, username: "code-folder-owner" });
  const textModel = "fixture/code-text";
  const pdfModel = "fixture/ocr-pdf";
  let heading: { code: string | null; title: string | null };
  const seen: { schema: string; model: string; prompt: string }[] = [];
  setOpenRouterTransportForTests(async (target, init) => {
    if (String(target).endsWith("/key")) return Response.json({
      data: { limit: 10, limit_remaining: 10, expires_at: "2099-01-01T00:00:00Z" },
    });
    if (String(target).endsWith("/models")) return Response.json({ data: [
      { id: textModel, architecture: { input_modalities: ["text"] } },
      { id: pdfModel, architecture: { input_modalities: ["text", "file"] } },
    ] });
    const body = JSON.parse(String(init?.body));
    const schema = body.response_format.json_schema.name;
    const prompt = body.messages[0].content.map((part: { text?: string }) => part.text ?? "").join("\n");
    seen.push({ schema, model: body.model, prompt });
    let reply: unknown;
    if (schema === "grecaptcha_printed_test_heading") reply = heading;
    else if (schema === "grecaptcha_scan_transcription") reply = {
      wrongTest: false, issue: null, pages: [{ pdfPage: 1, printedPage: 1, printedTotal: 1 }],
      questions: [{ number: 1, printedText: "Describe a limitation.", issue: null, response: "A limitation.", marks: [] }],
    };
    else if (schema === "research_captcha_free_response_grades") {
      const items = JSON.parse(prompt.split("Questions, rubrics, and responses:\n")[1]);
      reply = { grades: items.map(({ questionId }: { questionId: string }) => ({
        questionId, feedback: "Graded.", criteria: [{ criterionIndex: 0, pointsAwarded: 100, justification: "Supported.", evidence: [] }],
      })) };
    } else reply = { summary: schema, criteria: [{ criterion: "Details", points: 100, guidance: "Explain." }] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] });
  });
  await saveOpenRouterCredential(owner.id, "sk-fixture-code-folder");
  const archive = (sample: string) => zipSync({ "sample/main.py": strToU8(`def demo():\n    return "${sample}"\n`) });
  repoDownload.mockResolvedValue({
    bytes: archive("linked project"),
    name: "course/project.zip",
    source: { kind: "repo", host: "github.com", repo: "course/project", ref: "main", commitSha: "a".repeat(40) },
  });
  const id = randomUUID();
  const params = { params: Promise.resolve({ id }) };
  const url = `http://localhost/api/test-folders/${id}`;
  const action = (body: object) => updateFolder(new Request(url, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), params);
  const wait = async (response: Response) => {
    const { jobId, error } = await response.json();
    expect(response.status, error).toBe(202);
    await expect.poll(async () => (await getOwnedJob(jobId, owner.id)).status).toBe("completed");
    return (await getOwnedJob(jobId, owner.id)).result;
  };
  async function generate(form: FormData) {
    form.set("folderId", id);
    form.set("inputKey", randomUUID());
    return wait(await uploadReport(new Request("http://localhost/api/question-sets", { method: "POST", headers, body: form })));
  }
  const initial = new FormData();
  for (const [name, value] of Object.entries({
    folderName: "Code projects", modelId: textModel, materialKind: "code", pdfEngine: "native",
    blocks: JSON.stringify([blocks[1]]),
  })) initial.set(name, value);
  initial.set("codebase", new File([new Uint8Array(archive("uploaded project"))], "first.zip", { type: "application/zip" }));
  const first = await generate(initial);
  expect((await downloadGradeReports(new Request(`${url}/grade-reports`), params)).status).toBe(409);
  const later = new FormData();
  later.set("repoUrl", "https://github.com/course/project");
  later.set("repoToken", "temporary-fixture-token");
  const late = await generate(later);
  const folder = (await listCreatedTests(owner.id))[0];
  expect(folder.materialKind).toBe("code");
  expect(folder.children?.map(({ id }) => id)).toEqual(expect.arrayContaining([first.questionSetId, late.questionSetId]));
  expect(parseBundle(readManuscript(late.questionSetId, "code")).source).toMatchObject({ commitSha: "a".repeat(40) });
  const groupJobs = () => db.select().from(jobs).where(eq(jobs.folderId, id)).all();
  expect(groupJobs().every((job) => !job.payloadJson.includes("temporary-fixture-token"))).toBe(true);
  const overview = await getQuestionSetOverview(first.questionSetId, owner.id);
  expect(renderToStaticMarkup(createElement(PrintableQuestionSet, { overview, withKey: false })))
    .toContain(testCode(first.questionSetId));
  async function scan(tag: string, read: typeof heading) {
    heading = read;
    const form = new FormData();
    form.set("file", new File([pdf(tag)], "unpredictable scan.pdf", { type: "application/pdf" }));
    return wait(await updateFolder(new Request(url, { method: "POST", headers, body: form }), params));
  }
  const firstScan = await scan("code-first", { title: null, code: testCode(first.questionSetId) });
  expect((await action({ action: "grade", version: 0, regrade: false })).status).toBe(202);
  const countCompleted = (type: string) => groupJobs().filter((job) => job.type === type && job.status === "completed").length;
  await expect.poll(() => countCompleted("grading")).toBe(1);
  const target = await getQuestionSetOverview(late.questionSetId, owner.id);
  const laterScan = await scan("code-late", { title: target.paperName, code: null });
  expect(db.select().from(attempts).where(eq(attempts.id, laterScan.attemptId)).get()?.status).toBe("submitted");
  const mixed = await downloadGradeReports(new Request(`${url}/grade-reports`), params);
  expect(mixed.status).toBe(200);
  const rendered = Object.values(unzipSync(new Uint8Array(await mixed.arrayBuffer())));
  expect(rendered.map((bytes) => new TextDecoder().decode(bytes))).toEqual([
    pdf(`/attempt/${firstScan.attemptId}/report/print`),
  ]);
  const updated = await action({ action: "saveRubrics", version: 0, edits: [{ id: "model", rubricPrompt: "Check the code path." }] });
  expect(updated.status, await updated.text()).toBe(200);
  await expect.poll(() => countCompleted("folder_rubric")).toBe(2);
  const regenerated = seen.filter(({ schema }) => schema === "research_captcha_question_rubric");
  expect(regenerated.some(({ prompt }) => prompt.includes("uploaded project"))).toBe(true);
  expect(regenerated.some(({ prompt }) => prompt.includes("linked project"))).toBe(true);
  expect((await action({ action: "grade", version: 1, regrade: true })).status).toBe(202);
  await expect.poll(() => countCompleted("grading")).toBe(3);
  expect(seen.filter(({ schema }) => schema.startsWith("grecaptcha_")).every(({ model }) => model === pdfModel)).toBe(true);
  expect(seen.filter(({ schema }) => schema.startsWith("research_captcha_")).every(({ model }) => model === textModel)).toBe(true);

  const toFixed = await action({
    action: "saveRubrics", version: 1, edits: [{
      id: "model", modelWrittenRubric: false, fixedRubric: manual, prompt: "This prompt must never be written.",
    }],
  });
  expect(toFixed.status, await toFixed.text()).toBe(200);
  const fixedPage = renderToStaticMarkup(await FolderRubricPage(params));
  expect(fixedPage).toMatch(/id="model-prompt"[^>]*readonly=""/i);
  expect(fixedPage).toContain("Describe a limitation.");
  expect(fixedPage).toContain("Original manual rubric");
  expect(fixedPage).toContain("Use model-written rubrics instead");
  expect(fixedPage).toContain(`/?tab=created&amp;folder=${id}`);
  expect(countCompleted("folder_rubric")).toBe(2);
  expect((await action({ action: "grade", version: 2, regrade: true })).status).toBe(202);
  await expect.poll(() => countCompleted("grading")).toBe(5);
  const savedFixed = db.select().from(attempts).where(eq(attempts.id, laterScan.attemptId)).get()!;
  expect(JSON.parse(savedFixed.gradingJson!).questions[0].rubric.summary).toBe(manual.summary);

  const toModel = await action({ action: "saveRubrics", version: 2, edits: [{ id: "model", modelWrittenRubric: true }] });
  expect(toModel.status, await toModel.text()).toBe(200);
  await expect.poll(() => countCompleted("folder_rubric")).toBe(4);
  const modelPage = renderToStaticMarkup(await FolderRubricPage(params));
  expect(modelPage).toContain("Use the fixed rubric instead");
  expect(modelPage).toContain("Check the code path.");
  expect(ownedTestFolder(id, owner.id).setup.blocks[0]).toMatchObject({
    prompt: blocks[1].prompt, fixedRubric: manual, rubricPrompt: "Check the code path.", modelWrittenRubric: true,
  });
  const afterSwitch = await getQuestionSetOverview(first.questionSetId, owner.id);
  expect(afterSwitch.items).toEqual(overview.items);
});
