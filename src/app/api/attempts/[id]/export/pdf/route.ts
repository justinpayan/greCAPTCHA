import { cookies } from "next/headers";

import { ownedPortableAttempt } from "@/lib/attempt-portability";
import { attemptReportTitle } from "@/lib/attempt-report-title";
import { SESSION_COOKIE } from "@/lib/auth";
import { sanitizePdfFilenameStem } from "@/lib/question-pdf-filenames";
import { renderPrintPdfs } from "@/lib/question-pdf-renderer";
import { requireTestAdministrator } from "@/lib/session";
import { publicErrorMessage } from "@/lib/user-facing-error";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTestAdministrator();
    const { id } = await context.params;
    const { attempt, set } = ownedPortableAttempt(id, user.id);
    if (attempt.status !== "graded" || !attempt.gradingJson) {
      return Response.json({ error: "Grade this attempt to export its report." }, { status: 409 });
    }
    const cookie = (await cookies()).get(SESSION_COOKIE);
    if (!cookie) throw new Error("Not authorised.");

    try {
      const encodedId = encodeURIComponent(id);
      const filename = (sanitizePdfFilenameStem(attemptReportTitle(set)) || "attempt") + "_report.pdf";
      const encodedFilename = encodeURIComponent(filename.toWellFormed()).replace(/['()*]/g, (character) =>
        "%" + character.charCodeAt(0).toString(16).toUpperCase(),
      );
      const [pdf] = await renderPrintPdfs(
        [`/attempt/${encodedId}/report/print`],
        ".attempt-print-report .neutral-result",
        SESSION_COOKIE + "=" + encodeURIComponent(cookie.value),
        request.signal,
      );
      return new Response(Uint8Array.from(pdf), {
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="attempt-report.pdf"; filename*=UTF-8''${encodedFilename}`,
          "Cache-Control": "private, no-store",
        },
      });
    } catch (error) {
      if (!request.signal.aborted) console.error("Attempt report PDF export failed.", error);
      return Response.json({ error: "Unable to prepare the report PDF." }, { status: 500 });
    }
  } catch (error) {
    const message = publicErrorMessage(error, "Unable to export the attempt.");
    return Response.json({ error: message }, {
      status: message === "Attempt not found." ? 404 : message === "Not authorised." ? 401 : 400,
    });
  }
}
