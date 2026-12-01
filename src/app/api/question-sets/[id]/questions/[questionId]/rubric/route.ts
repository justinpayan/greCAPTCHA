import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import { questionSets } from "@/db/schema";
import { parseBundle } from "@/lib/code-bundle";
import { readManuscript } from "@/lib/manuscripts";
import { generateExistingQuestionRubric, type GenerationMaterial } from "@/lib/openrouter";
import { requireOpenRouterCredential } from "@/lib/openrouter-credentials";
import { errorResponseBody } from "@/lib/openrouter-errors";
import { QuestionEditConflict } from "@/lib/question-set-edits";
import { endpointOf, type PdfEngine, type StoredQuestion } from "@/lib/quiz";
import { assertSameOrigin } from "@/lib/security";
import { requireTestAdministrator } from "@/lib/session";

export const runtime = "nodejs";
export const maxDuration = 300;

const rubricRequest = z.object({
  expectedRevision: z.number().int().nonnegative(),
  question: z.string().refine((value) => value.trim().length > 0),
  instructions: z.string().max(20_000),
});

export async function POST(request: Request, context: { params: Promise<{ id: string; questionId: string }> }) {
  try {
    assertSameOrigin(request);
    const user = await requireTestAdministrator();
    const { id, questionId } = await context.params;
    const owned = and(eq(questionSets.id, id), eq(questionSets.ownerUserId, user.id));
    const set = db.select().from(questionSets).where(owned).get();
    if (!set) return Response.json({ error: "Question set not found." }, { status: 404 });
    const parsed = rubricRequest.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json({ error: "Enter question text and keep rubric instructions within 20,000 characters." }, { status: 400 });
    }
    const { expectedRevision, question, instructions } = parsed.data;
    if (set.questionRevision !== expectedRevision) throw new QuestionEditConflict();
    const target = (JSON.parse(set.questionsJson) as StoredQuestion[]).find(({ id }) => id === questionId);
    if (target?.type !== "free_response") {
      return Response.json({ error: "Free-response question not found." }, { status: 404 });
    }
    const endpoint = endpointOf(set);
    const apiKey = await requireOpenRouterCredential(user.id, endpoint);
    const material: GenerationMaterial = set.materialKind === "code"
      ? { kind: "code", bundle: parseBundle(readManuscript(set.id, "code")) }
      : {
          kind: "pdf",
          file: new File([new Uint8Array(readManuscript(set.id))], set.paperName, { type: "application/pdf" }),
          pdfEngine: set.pdfEngine as PdfEngine,
        };
    const rubric = await generateExistingQuestionRubric({
      apiKey, endpoint, material, question, instructions,
      modelId: set.modelId, contributions: set.contributions,
    });
    const current = db.select({ revision: questionSets.questionRevision }).from(questionSets).where(owned).get();
    if (current?.revision !== expectedRevision) throw new QuestionEditConflict();
    return Response.json({ rubric });
  } catch (error) {
    return Response.json(errorResponseBody(error, "Unable to generate a valid rubric."), {
      status: error instanceof QuestionEditConflict ? 409 : 400,
    });
  }
}
