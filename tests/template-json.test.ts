import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ token: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => name === "rc_session" && session.token ? { value: session.token } : undefined,
  }),
}));

import { GET as exportTemplate } from "@/app/api/templates/[id]/export/route";
import { GET as loadTemplate } from "@/app/api/templates/[id]/route";
import { POST as importTemplate } from "@/app/api/templates/import/route";
import { db } from "@/db";
import { users } from "@/db/schema";
import { createAccountSession, registerAccount } from "@/lib/accounts";
import { getQuestionSetOverview } from "@/lib/catalog";
import { enqueueGenerationJob, getOwnedJob } from "@/lib/jobs";
import { setOpenRouterTransportForTests } from "@/lib/openrouter";
import { generationConfigSchema, studyTemplateConfigSchema } from "@/lib/quiz";
import { readTemplateDocument } from "@/lib/template-document";
import { getTemplate, listTemplates, saveTemplate } from "@/lib/templates";

const docs = readFileSync("docs/template-json.md", "utf8").replace(/\r\n/g, "\n");
const example = readTemplateDocument(JSON.parse(docs.split("```json\n")[1].split("\n```")[0]));
const templateName = "Résumé: mécanismes";
const modelId = "test/portable-template";
const sourceConfig = studyTemplateConfigSchema.parse({
  ...example.config, modelId, randomize: true, pdfEngine: "mistral-ocr",
});
let owner: { id: string; token: string };
let recipient: { id: string; token: string };
let savedId: string;

async function administrator(username: string) {
  const account = await registerAccount({ username, password: "fixture password" });
  db.update(users).set({ verifiedEmail: username + "@example.org", mfaSecret: "fixture-factor" })
    .where(eq(users.id, account.id)).run();
  return { id: account.id, token: await createAccountSession(account.id, { mfaVerified: true }) };
}

beforeAll(async () => {
  owner = await administrator("template-owner");
  recipient = await administrator("template-recipient");
  const saved = await saveTemplate(owner.id, templateName, sourceConfig, "creator", "creator");
  savedId = saved.id;
});

beforeEach(() => {
  session.token = owner.token;
});

function download(id = savedId) {
  return exportTemplate(new Request("http://localhost/api/templates/" + id + "/export"), {
    params: Promise.resolve({ id }),
  });
}

function upload(document: unknown, name?: string) {
  return importTemplate(new Request("http://localhost/api/templates/import", {
    method: "POST",
    headers: { host: "localhost", origin: "http://localhost", "Content-Type": "application/json" },
    body: JSON.stringify({ document, name }),
  }));
}

it("downloads the saved configuration and round-trips all cards into a fresh template in another account", async () => {
  const response = await download();
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
  expect(response.headers.get("content-disposition")).toContain("R%C3%A9sum%C3%A9_%20m%C3%A9canismes.template.json");
  expect(response.headers.get("cache-control")).toContain("no-store");
  const document = await response.json();
  expect(document).toEqual({ ...example, name: templateName, config: sourceConfig });

  session.token = recipient.token;
  const imported = await upload(document);
  expect(imported.status).toBe(201);
  const { template } = await imported.json();
  expect(template.id).not.toBe(savedId);
  const loaded = await loadTemplate(new Request("http://localhost/api/templates/" + template.id), {
    params: Promise.resolve({ id: template.id }),
  });
  expect(loaded.status).toBe(200);
  expect(await loaded.json()).toMatchObject({ template: {
    name: templateName, config: sourceConfig, invitationShareToken: null, materialFileName: null,
  } });
  expect(await (await download(template.id)).json()).toEqual(document);
});

it("requires administrator access and ownership and excludes invitation tests", async () => {
  const invitation = await saveTemplate(owner.id, "Invitation only", sourceConfig, "taker", "taker");
  expect((await download(invitation.id)).status).toBe(400);
  session.token = recipient.token;
  expect((await download()).status).toBe(404);
  session.token = "";
  expect((await download()).status).toBe(403);
  expect((await upload(example)).status).toBe(403);
});

it("rejects invalid JSON, versions, fields, duplicate IDs, and unavailable endpoints", async () => {
  const invalidJson = await importTemplate(new Request("http://localhost/api/templates/import", {
    method: "POST", headers: { host: "localhost", origin: "http://localhost" }, body: "{",
  }));
  expect(invalidJson.status).toBe(400);
  expect(await invalidJson.json()).toMatchObject({ error: expect.stringContaining("not valid JSON") });
  for (const [document, message] of [
    [{ ...example, version: 2 }, "unsupported"],
    [{ ...example, config: { blocks: [{ ...example.config.blocks[0], distractorsPerBlank: -1 }] } }, "config.blocks.0.distractorsPerBlank"],
    [{ ...example, config: { blocks: [example.config.blocks[0], example.config.blocks[0]] } }, "config.blocks.1.id"],
    [{ ...example, config: { blocks: [{ ...example.config.blocks[2], fixedRubric: { criteria: {} } }] } }, "config.blocks.0.fixedRubric"],
    [{ ...example, config: { ...example.config, endpoint: "missing-institution" } }, "model endpoint"],
  ] as const) {
    const response = await upload(document);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining(message) });
  }
  expect((await listTemplates(owner.id)).some((item) => item.name === example.name)).toBe(false);
});

it("reports conflicts without overwriting and allows retrying with a new name", async () => {
  const original = await getTemplate(savedId, owner.id);
  const document = { ...example, name: templateName.toLowerCase() };
  const conflict = await upload(document);
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ name: document.name });
  expect(await getTemplate(savedId, owner.id)).toEqual(original);
  const imported = await upload(document, "Another draft");
  expect(imported.status).toBe(201);
  const retries = await Promise.all([upload(document, "Concurrent copy"), upload(document, "concurrent copy")]);
  expect(retries.map((response) => response.status).sort()).toEqual([201, 409]);
  expect((await listTemplates(owner.id)).filter((item) => item.name.toLowerCase() === "concurrent copy")).toHaveLength(1);
});

it("imports unfinished fixed questions and rubrics for editing", async () => {
  const draft = {
    ...example,
    name: "Incomplete draft",
    config: { blocks: [{ ...example.config.blocks[3], prompt: "", modelWrittenRubric: false }] },
  };
  const imported = await upload(draft);
  expect(imported.status).toBe(201);
  const { template } = await imported.json();
  const loaded = await getTemplate(template.id, owner.id);
  expect(loaded.config.blocks).toEqual(draft.config.blocks);
  expect(generationConfigSchema.safeParse(loaded.config.blocks).success).toBe(false);
});

it("generates an imported configuration through the existing job flow", async () => {
  const imported = await upload({ ...example, config: { ...example.config, modelId } }, "Generation setup");
  expect(imported.status).toBe(201);
  const { template } = await imported.json();
  const { config } = await getTemplate(template.id, owner.id);
  const inferenceSchemas: string[] = [];
  setOpenRouterTransportForTests(async (input, init) => {
    if (String(input).endsWith("/models")) {
      return Response.json({ data: [{ id: modelId, name: "Test", architecture: { input_modalities: ["file"] } }] });
    }
    const schema = JSON.parse(String(init?.body)).response_format.json_schema.name;
    inferenceSchemas.push(schema);
    const candidates = (fields: Record<string, unknown>) => ({ questions: [1, 2].map((page) => ({
      prompt: "What is the main result?", description: "Checks a result.", page, ...fields,
    })) });
    const responses: Record<string, unknown> = {
      research_captcha_fill_questions: candidates({
        prompt: "The key term is {{term}}.",
        blanks: [{ id: "term", answer: "Controls", distractors: ["Treatments", "Outcomes"] }],
      }),
      research_captcha_multiple_choice_questions: candidates({
        answer: "Primary", distractors: ["Secondary", "Tertiary", "Final"], rationale: "It is stated.",
      }),
      research_captcha_fixed_rubric_questions: candidates({}),
      research_captcha_free_response_rubric: {
        summary: "Describe a control.",
        criteria: [{ criterion: "Reasoning", points: 100, guidance: "Use the source." }],
      },
    };
    if (!(schema in responses)) throw new Error("Unexpected model request.");
    return Response.json({ choices: [{ message: { content: JSON.stringify(responses[schema]) } }] });
  });
  const { jobId } = await enqueueGenerationJob(owner.id, new File(["%PDF-1.7 fixture"], "study.pdf", {
    type: "application/pdf",
  }), {
    setName: "Generated from import", apiKeyPayer: "creator", materialUploader: "creator",
    contributions: "", modelId: config.modelId, pdfEngine: config.pdfEngine, randomize: config.randomize,
    overallTimeLimitSeconds: config.overallTimeLimitSeconds, blocks: generationConfigSchema.parse(config.blocks),
  }, "sk-or-fixture");
  await expect.poll(async () => {
    const job = await getOwnedJob(jobId, owner.id);
    return job.status === "failed" ? job.error : job.status;
  }).toBe("completed");
  expect(inferenceSchemas).toEqual([
    "research_captcha_fill_questions", "research_captcha_multiple_choice_questions",
    "research_captcha_fixed_rubric_questions", "research_captcha_free_response_rubric",
  ]);
  const { questionSetId } = (await getOwnedJob(jobId, owner.id)).result as { questionSetId: string };
  const overview = await getQuestionSetOverview(questionSetId, owner.id);
  expect(overview.items.map(({ type }) => type)).toEqual(["multiple_choice", "fill_blank", "free_response", "free_response"]);
  expect(overview.items[2].question).toMatchObject({ rubric: { fixed: true } });
  expect(overview.items[3].question).toMatchObject({ prompt: config.blocks[3].prompt });
  expect((await upload(example, "generated from import")).status).toBe(409);
});
