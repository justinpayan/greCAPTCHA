import { getQuestionSetOverview } from "@/lib/catalog";
import { publishQuestionEdits, QuestionEditConflict } from "@/lib/question-set-edits";
import { assertSameOrigin } from "@/lib/security";
import { requireTestAdministrator } from "@/lib/session";
import { publicErrorMessage } from "@/lib/user-facing-error";

export const runtime = "nodejs";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTestAdministrator();
    assertSameOrigin(request);
    const { id } = await context.params;
    publishQuestionEdits(id, user.id, await request.json());
    return Response.json({ overview: await getQuestionSetOverview(id, user.id) });
  } catch (error) {
    const message = publicErrorMessage(error, "Unable to save the questions.");
    const status = error instanceof QuestionEditConflict ? 409 : message === "Question set not found." ? 404 : 400;
    return Response.json({ error: message }, { status });
  }
}
