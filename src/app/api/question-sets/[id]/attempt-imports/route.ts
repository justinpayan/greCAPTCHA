import { parseAttemptDocument, participantLabelSchema } from "@/lib/attempt-document";
import { ownedImportSet, savePortableAttempt } from "@/lib/attempt-portability";
import { enqueueAttemptScan } from "@/lib/jobs";
import { requireOpenRouterCredential } from "@/lib/openrouter-credentials";
import { endpointOf } from "@/lib/quiz";
import { assertSameOrigin } from "@/lib/security";
import { requireTestAdministrator } from "@/lib/session";
import { MAX_PDF_BYTES, MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL, pdfTooLargeMessage } from "@/lib/uploads";
import { publicErrorMessage } from "@/lib/user-facing-error";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTestAdministrator();
    assertSameOrigin(request);
    const { id } = await context.params;
    const set = ownedImportSet(id, user.id);
    const oversized = () => Response.json({ error: `Uploads must be ${MAX_UPLOAD_LABEL} or smaller.` }, { status: 413 });
    if (Number(request.headers.get("content-length")) > MAX_UPLOAD_BYTES) return oversized();
    const type = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (type === "application/json") {
      const body = await request.arrayBuffer();
      if (body.byteLength > MAX_UPLOAD_BYTES) return oversized();
      let value: unknown;
      try {
        value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
      } catch {
        throw new Error("The file is not valid JSON. Choose a UTF-8 attempt JSON document.");
      }
      const document = parseAttemptDocument(value);
      return Response.json(savePortableAttempt(set, document), { status: 201 });
    }
    if (type !== "multipart/form-data") {
      return Response.json({ error: "Upload an attempt JSON document or a completed PDF printout." }, { status: 415 });
    }
    const form = await request.formData().catch(() => {
      throw new Error("Could not read the upload. Choose one PDF and try again.");
    });
    const file = form.get("file");
    if (!(file instanceof File) || !file.name.toLowerCase().endsWith(".pdf") || form.getAll("file").length !== 1) {
      throw new Error("Choose one completed test printout as a PDF.");
    }
    if (file.size > MAX_PDF_BYTES) return Response.json({ error: pdfTooLargeMessage(file.size) }, { status: 413 });
    const label = participantLabelSchema.safeParse(form.get("participantLabel") ?? "");
    if (!label.success) throw new Error("Participant labels must be 120 characters or fewer.");
    const bytes = Buffer.from(await file.arrayBuffer());
    if (bytes.subarray(0, 5).toString("ascii") !== "%PDF-") throw new Error("The selected file is not a valid PDF.");
    await requireOpenRouterCredential(user.id, endpointOf(set));
    return Response.json(enqueueAttemptScan(user.id, set.id, set.questionRevision, bytes, label.data || undefined), { status: 202 });
  } catch (error) {
    const message = publicErrorMessage(error, "Unable to import the attempt.");
    return Response.json({ error: message }, {
      status: message === "Question set not found." ? 404 : message === "Not authorised." ? 401 : 400,
    });
  }
}
