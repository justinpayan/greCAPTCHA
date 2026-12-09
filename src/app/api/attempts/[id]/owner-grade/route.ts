import { ownedPortableAttempt } from "@/lib/attempt-portability";
import { enqueueGradingJob } from "@/lib/jobs";
import { requireOpenRouterCredential } from "@/lib/openrouter-credentials";
import { endpointOf } from "@/lib/quiz";
import { assertSameOrigin } from "@/lib/security";
import { requireTestAdministrator } from "@/lib/session";
import { publicErrorMessage } from "@/lib/user-facing-error";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTestAdministrator();
    assertSameOrigin(request);
    const { id } = await context.params;
    const { attempt, set } = ownedPortableAttempt(id, user.id);
    if (!attempt.imported || (attempt.status !== "submitted" && attempt.status !== "graded")) {
      return Response.json({ error: "Only submitted imported attempts can be graded here." }, { status: 409 });
    }
    if (attempt.status !== "graded") await requireOpenRouterCredential(user.id, endpointOf(set));
    const response = await enqueueGradingJob(id, { credentialOwnerUserId: user.id });
    return Response.json(response, { status: "jobId" in response ? 202 : 200 });
  } catch (error) {
    const message = publicErrorMessage(error, "Unable to start grading.");
    return Response.json({ error: message }, {
      status: message === "Attempt not found." ? 404 : message === "Not authorised." ? 401 : 400,
    });
  }
}
