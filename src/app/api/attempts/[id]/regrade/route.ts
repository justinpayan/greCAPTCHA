import { ownedPortableAttempt } from "@/lib/attempt-portability";
import { enqueueGradingJob } from "@/lib/jobs";
import { assertSameOrigin, enforceRateLimit, rateLimitResponse, RateLimitError } from "@/lib/security";
import { requireTestAdministrator } from "@/lib/session";
import { publicErrorMessage } from "@/lib/user-facing-error";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTestAdministrator();
    assertSameOrigin(request);
    const { id } = await context.params;
    const { attempt } = ownedPortableAttempt(id, user.id);
    if (attempt.status !== "graded") {
      return Response.json({ error: "Only graded attempts can be regraded." }, { status: 409 });
    }
    await enforceRateLimit(request, "evaluation", user.id, 20, 60 * 60);
    const job = await enqueueGradingJob(id, { credentialOwnerUserId: user.id }, { regrade: true });
    return Response.json(job, { status: 202 });
  } catch (error) {
    if (error instanceof RateLimitError) return rateLimitResponse(error);
    const message = publicErrorMessage(error, "Unable to start regrading.");
    return Response.json({ error: message }, {
      status: message === "Attempt not found." ? 404 : message === "Not authorised." ? 401 : 400,
    });
  }
}
