import { exportPortableAttempt } from "@/lib/attempt-portability";
import { requireTestAdministrator } from "@/lib/session";
import { publicErrorMessage } from "@/lib/user-facing-error";

export const runtime = "nodejs";

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTestAdministrator();
    const { id } = await context.params;
    const document = exportPortableAttempt(id, user.id);
    const filename = `attempt-${encodeURIComponent(id)}.attempt.json`;
    return new Response(JSON.stringify(document, null, 2) + "\n", {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="attempt.json"; filename*=UTF-8''${filename}`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    const message = publicErrorMessage(error, "Unable to export this attempt.");
    return Response.json({ error: message }, {
      status: message === "Attempt not found." ? 404 : message === "Not authorised." ? 401 : 400,
    });
  }
}
