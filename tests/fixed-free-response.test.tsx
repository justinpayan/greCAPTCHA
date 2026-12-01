import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { PrintableQuestionSet } from "@/components/printable-question-set";
import { GradedFreeResponse } from "@/components/quiz/graded-response";
import { QuestionPrompt } from "@/components/quiz/question-prompt";
import { db } from "@/db";
import { attemptAnswers } from "@/db/schema";
import { registerAccount } from "@/lib/accounts";
import { submitAttempt } from "@/lib/attempt-submit";
import { createAttempt, getAttemptState, navigateAttempt } from "@/lib/attempts";
import { getQuestionSetOverview } from "@/lib/catalog";
import { generationCost, gradingCost, invitationCostEstimate } from "@/lib/cost-estimate";
import { ensureGraded } from "@/lib/grading";
import { enqueueGenerationJob, getOwnedJob } from "@/lib/jobs";
import { generateQuestionBlock, setOpenRouterTransportForTests } from "@/lib/openrouter";
import { generationConfigSchema, questionBlockSchema, studyTemplateConfigSchema } from "@/lib/quiz";
import { getTemplate, saveTemplate } from "@/lib/templates";

const file = new File(["%PDF-1.7 mock source"], "source.pdf", { type: "application/pdf" });
const manualText = "  What changes?\nExplain why.  ";
const modelText = "Why is this important?\n\n  Give an example.";
const rubricPrompt = "Credit an example only if it is grounded in the paper.";
const manual = questionBlockSchema.parse({
  id: "manual",
  name: "Manual",
  type: "fixed_free_response",
  prompt: manualText,
  fixedRubric: {
    summary: "Explain the mechanism.",
    levels: [{ label: "Full", percent: 100 }, { label: "None", percent: 0 }],
    criteria: [{ criterion: "Mechanism", points: 100, descriptions: ["Clear", "Missing"] }],
  },
});
const model = questionBlockSchema.parse({
  id: "model",
  type: "fixed_free_response",
  prompt: modelText,
  rubricPrompt,
});
const ordinary = questionBlockSchema.parse({
  id: "ordinary",
  type: "free_response",
  count: 1,
  candidatePoolSize: 1,
  prompt: "Generate a question about the comparison.",
});
const writtenRubric = {
  summary: "Connect the answer to the paper.",
  criteria: [{ criterion: "Evidence", points: 100, guidance: "Accept a relevant example." }],
};
const price = { promptPerToken: 1e-6, completionPerToken: 2e-6 };
const modelId = "test/fixed-responses";

it("saves fixed-question drafts and requires text and exactly one question at generation", () => {
  const draft = { ...model, prompt: " \n " };
  expect(studyTemplateConfigSchema.parse({ blocks: [draft] }).blocks).toEqual([draft]);
  expect(generationConfigSchema.safeParse([draft]).success).toBe(false);
  expect(questionBlockSchema.safeParse({ ...model, count: 2, candidatePoolSize: 2 }).success).toBe(false);
  expect(generationConfigSchema.parse([{ ...model, prompt: "Why?" }])[0].prompt).toBe("Why?");
});

it("generates a mixed set, preserves both fixed prompts, and grades them through the normal workflow", async () => {
  const calls: Array<{ schema: string; prompt: string; file: string | undefined }> = [];
  setOpenRouterTransportForTests(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/models")) {
      return Response.json({ data: [{
        id: modelId, name: "Test model",
        architecture: { input_modalities: ["text", "file"] },
        pricing: { prompt: String(price.promptPerToken), completion: String(price.completionPerToken) },
      }] });
    }
    if (!url.endsWith("/chat/completions")) throw new Error(`Unexpected request: ${url}`);
    const body = JSON.parse(String(init?.body));
    const schema = body.response_format.json_schema.name as string;
    const content = body.messages[0].content as Array<{ type: string; text?: string; file?: { filename: string } }>;
    const prompt = content.find((part) => part.type === "text")?.text ?? "";
    calls.push({ schema, prompt, file: content.find((part) => part.type === "file")?.file?.filename });
    let reply;
    switch (schema) {
      case "research_captcha_free_response_rubric":
        expect(Object.keys(body.response_format.json_schema.schema.properties)).toEqual(["summary", "criteria"]);
        reply = { ...writtenRubric, prompt: "An unsolicited rewrite." };
        break;
      case "research_captcha_free_response_questions":
        reply = { questions: [{ prompt: "What was compared?", description: "Checks comparison.", page: 1, rubric: writtenRubric }] };
        break;
      case "research_captcha_free_response_grades": {
        const marker = "Questions, rubrics, and responses:\n";
        const items = JSON.parse(prompt.slice(prompt.indexOf(marker) + marker.length)) as Array<{ questionId: string }>;
        reply = { grades: items.map(({ questionId }) => ({
          questionId,
          feedback: "Correct.",
          criteria: [{ criterionIndex: 0, pointsAwarded: 100, justification: "Explains the mechanism.", evidence: [] }],
        })) };
        break;
      }
      default: throw new Error(`Unexpected schema: ${schema}`);
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] });
  });

  const user = await registerAccount({ username: "fixed-questions", password: "long test password" });
  const config = studyTemplateConfigSchema.parse({ modelId, blocks: [manual, model, ordinary] });
  const saved = await saveTemplate(user.id, "Fixed prompts draft", config, "creator", "creator");
  expect((await getTemplate(saved.id, user.id)).config.blocks).toEqual(config.blocks);
  const estimate = await invitationCostEstimate({
    id: saved.id, materialUploader: "taker", config: { ...config, blocks: [manual, model] },
  });
  expect(estimate.generation).toEqual(generationCost({
    price, blocks: [model], pages: estimate.pages, pdfEngine: "native",
  }));
  expect(estimate.grading).toEqual(gradingCost({
    price, freeResponseBlocks: [1, 1], pages: estimate.pages, pdfEngine: "native",
  }));

  const job = await enqueueGenerationJob(user.id, file, {
    apiKeyPayer: "taker", materialUploader: "creator", setName: "Fixed prompts set",
    contributions: "All sections", modelId, pdfEngine: "native", randomize: false,
    overallTimeLimitSeconds: null, blocks: generationConfigSchema.parse(config.blocks),
  }, "sk-or-fixture");
  await expect.poll(async () => (await getOwnedJob(job.jobId, user.id)).status).toBe("completed");
  expect(calls.map((call) => call.schema)).toEqual([
    "research_captcha_free_response_rubric", "research_captcha_free_response_questions",
  ]);
  expect(calls[0]).toMatchObject({ file: "source.pdf" });
  expect(calls[0].prompt).toContain(modelText);
  expect(calls[0].prompt).toContain(rubricPrompt);
  const { questionSetId } = (await getOwnedJob(job.jobId, user.id)).result as { questionSetId: string };
  const overview = await getQuestionSetOverview(questionSetId, user.id);
  expect(overview.items.map((item) => item.question)).toMatchObject([
    { type: "free_response", prompt: "What was compared?", sourcePage: 1 },
    { type: "free_response", prompt: manualText, fixedPrompt: { gradingSummary: "Explain the mechanism." } },
    { type: "free_response", prompt: modelText, fixedPrompt: {}, rubric: writtenRubric },
  ]);

  const { attemptId } = await createAttempt({ questionSetId });
  const initial = await getAttemptState(attemptId);
  expect(initial).toHaveProperty("attempt.question.prompt", "What was compared?");
  const answer = "The source explains the mechanism.";
  await db.insert(attemptAnswers).values(overview.items.slice(1).map((item) => ({
    id: randomUUID(), attemptId, questionId: item.questionId, questionType: "free_response",
    answerJson: JSON.stringify({ response: answer }), startedAt: new Date().toISOString(),
  })));
  const participantView = await navigateAttempt(attemptId, 1);
  expect(participantView).toHaveProperty("attempt.question.prompt", manualText);
  expect(participantView).toHaveProperty("attempt.question.fixedPrompt.gradingSummary", "Explain the mechanism.");
  expect(participantView).not.toHaveProperty("attempt.question.rubric");
  expect(await submitAttempt(attemptId, "manual")).toMatchObject({ pendingEvaluation: true });
  const result = await ensureGraded(attemptId, "sk-or-fixture");
  expect(result.questions.slice(1)).toMatchObject([
    { prompt: manualText, fixedPrompt: { gradingSummary: "Explain the mechanism." }, response: answer, score: 100 },
    { prompt: modelText, fixedPrompt: {}, response: answer, score: 100 },
  ]);
  for (const [index, questionText] of [manualText, modelText].entries()) {
    const call = calls[2 + index];
    expect(call).toMatchObject({ schema: "research_captcha_free_response_grades", file: "source.pdf" });
    expect(call.prompt).toContain(JSON.stringify(questionText));
    expect(call.prompt).toContain(answer);
  }
  expect(calls[2].prompt).toContain('"allowedPoints":[0,100]');
  expect(calls[3].prompt).toContain(writtenRubric.criteria[0].guidance);
  const reviewed = result.questions[1];
  if (reviewed.type !== "free_response") throw new Error("Expected the fixed free-response review.");
  const display = renderToStaticMarkup(<QuestionPrompt text={reviewed.prompt} fixedPrompt={reviewed.fixedPrompt} />);
  expect(renderToStaticMarkup(<GradedFreeResponse review={reviewed} />)).toContain(display);
  expect(display).toContain(`<span class="fixed-question-text">${manualText}</span>`);
  expect(display).toContain('<span class="grading-summary">How your answer is graded: Explain the mechanism.</span>');
  const handout = renderToStaticMarkup(<PrintableQuestionSet overview={overview} withKey={false} />);
  expect(handout).toContain(display);
  expect(handout).toContain(modelText);
  expect(handout).not.toContain(writtenRubric.summary);
  expect(renderToStaticMarkup(<PrintableQuestionSet overview={overview} withKey />)).toContain(writtenRubric.summary);
});

it("rejects incorrect rubric totals in both fixed-question and ordinary generation", async () => {
  setOpenRouterTransportForTests(async (_input, init) => {
    const rubric = { ...writtenRubric, criteria: [{ ...writtenRubric.criteria[0], points: 90 }] };
    const name = JSON.parse(String(init?.body)).response_format.json_schema.name;
    const output = name === "research_captcha_free_response_rubric"
      ? rubric
      : { questions: [{ prompt: "What was compared?", description: "Tests the method.", page: 1, rubric }] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] });
  });
  for (const block of [model, ordinary]) {
    await expect(generateQuestionBlock({
      apiKey: "sk-or-fixture", modelId, block, contributions: "", previousQuestions: [],
      material: { kind: "pdf", file, pdfEngine: "native" },
    })).rejects.toThrow("totals 90 points instead of 100");
  }
});
