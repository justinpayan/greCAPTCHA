import { isInvitationTemplate } from "@/lib/quiz";
import { requireTestAdministrator } from "@/lib/session";
import { createTemplateDocument } from "@/lib/template-document";
import { getTemplate } from "@/lib/templates";
import { publicErrorMessage } from "@/lib/user-facing-error";

export const runtime = "nodejs";

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  let user;
  try {
    user = await requireTestAdministrator();
  } catch (error) {
    return Response.json({ error: publicErrorMessage(error, "Not authorised.") }, { status: 403 });
  }

  try {
    const { id } = await context.params;
    const template = await getTemplate(id, user.id);
    if (isInvitationTemplate(template)) {
      return Response.json({ error: "Only saved question configurations can be exported." }, { status: 400 });
    }
    const document = createTemplateDocument(template.name, template.config);
    const stem = document.name.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_").replace(/[. ]+$/, "");
    const filename = (stem || "template") + ".template.json";
    const encodedFilename = encodeURIComponent(filename.toWellFormed()).replace(/['()*]/g, (char) =>
      "%" + char.charCodeAt(0).toString(16).toUpperCase(),
    );
    return new Response(JSON.stringify(document, null, 2) + "\n", {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": "attachment; filename=\"template.json\"; filename*=UTF-8''" + encodedFilename,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    const message = publicErrorMessage(error, "Unable to export the template.");
    return Response.json({ error: message }, { status: message === "Template not found." ? 404 : 400 });
  }
}
