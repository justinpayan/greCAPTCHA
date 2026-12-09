import { and, asc, eq, isNotNull } from "drizzle-orm";
import { zipSync } from "fflate";
import { cookies } from "next/headers";

import { db } from "@/db";
import { attempts, questionSets } from "@/db/schema";
import { renderAttemptReportPdfs } from "@/lib/attempt-report-pdf";
import { attemptReportTitle } from "@/lib/attempt-report-title";
import { SESSION_COOKIE } from "@/lib/auth";
import { sanitizePdfFilenameStem, uniquePdfFilenames } from "@/lib/pdf-filenames";
import { requireTestAdministrator } from "@/lib/session";
import { ownedTestFolder } from "@/lib/test-folders";
import { publicErrorMessage } from "@/lib/user-facing-error";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTestAdministrator();
    const { id } = await params;
    const folder = ownedTestFolder(id, user.id);
    const sessionCookie = (await cookies()).get(SESSION_COOKIE);
    if (!sessionCookie) throw new Error("Not authorised.");

    const reports = db.select({
      id: attempts.id,
      participant: attempts.takerUsername,
      name: questionSets.name,
      paperName: questionSets.paperName,
      materialKind: questionSets.materialKind,
    }).from(attempts)
      .innerJoin(questionSets, eq(questionSets.id, attempts.questionSetId))
      .where(and(eq(questionSets.folderId, folder.id), eq(questionSets.ownerUserId, user.id),
        eq(attempts.status, "graded"), isNotNull(attempts.gradingJson)))
      .orderBy(asc(questionSets.name), asc(attempts.createdAt), asc(attempts.id)).all();
    if (!reports.length) {
      return Response.json({ error: "Grade an attempt in this folder to download its report." }, { status: 409 });
    }

    const titles = reports.map((report) =>
      [attemptReportTitle(report), report.participant?.trim()].filter(Boolean).join(" — "),
    );
    const filenames = uniquePdfFilenames(titles, "_report.pdf", "attempt");
    try {
      const pdfs = await renderAttemptReportPdfs(
        reports.map(({ id }) => id),
        SESSION_COOKIE + "=" + encodeURIComponent(sessionCookie.value),
        request.signal,
      );
      const archive = zipSync(Object.fromEntries(filenames.map((filename, index) => [filename, pdfs[index]])), { level: 0 });
      const filename = (sanitizePdfFilenameStem(folder.name) || "test-folder") + "_grade_reports.zip";
      const encoded = encodeURIComponent(filename.toWellFormed()).replace(/['()*]/g, (character) =>
        "%" + character.charCodeAt(0).toString(16).toUpperCase(),
      );
      return new Response(Uint8Array.from(archive), {
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="grade-reports.zip"; filename*=UTF-8''${encoded}`,
          "Cache-Control": "private, no-store",
        },
      });
    } catch (error) {
      if (!request.signal.aborted) console.error("Folder grade report PDF export failed.", error);
      return Response.json({ error: "Unable to prepare the grade report PDFs." }, { status: 500 });
    }
  } catch (error) {
    const message = publicErrorMessage(error, "Unable to export the grade reports.");
    if (message === "Unable to export the grade reports." && !request.signal.aborted) {
      console.error("Folder grade report export failed before rendering.", error);
    }
    return Response.json({ error: message }, {
      status: message === "Test folder not found." ? 404 : message === "Not authorised." ? 401
        : message === "Unable to export the grade reports." ? 500 : 400,
    });
  }
}
