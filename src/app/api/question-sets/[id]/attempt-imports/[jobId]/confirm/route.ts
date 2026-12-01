import { confirmAttemptScan } from "@/lib/attempt-ocr";
import { assertSameOrigin } from "@/lib/security";
import { requireTestAdministrator } from "@/lib/session";
import { publicErrorMessage } from "@/lib/user-facing-error";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string; jobId: string }> }) {
  try {
    const user = await requireTestAdministrator();
    assertSameOrigin(request);
    const { id, jobId } = await context.params;
    const body = await request.json().catch(() => { throw new Error("Send the corrected answers as JSON."); });
    return Response.json(confirmAttemptScan(id, jobId, user.id, body?.answers));
  } catch (error) {
    const message = publicErrorMessage(error, "Unable to save the scan review.");
    return Response.json({ error: message }, {
      status: /not found\.$/.test(message) ? 404 : message === "Not authorised." ? 401 : 400,
    });
  }
}
