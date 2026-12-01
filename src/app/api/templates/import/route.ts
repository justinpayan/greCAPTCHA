import { z } from "zod";

import { assertSameOrigin } from "@/lib/security";
import { requireTestAdministrator } from "@/lib/session";
import { portableTemplateNameSchema, readTemplateDocument } from "@/lib/template-document";
import { saveTemplate, TemplateNameConflictError } from "@/lib/templates";
import { publicErrorMessage } from "@/lib/user-facing-error";

export const runtime = "nodejs";

const importRequest = z.strictObject({ document: z.unknown(), name: portableTemplateNameSchema.optional() });

export async function POST(request: Request) {
  let user;
  try {
    assertSameOrigin(request);
    user = await requireTestAdministrator();
  } catch (error) {
    return Response.json({ error: publicErrorMessage(error, "Not authorised.") }, { status: 403 });
  }

  try {
    const body: unknown = await request.json().catch(() => {
      throw new Error("The template import request is not valid JSON.");
    });
    const parsed = importRequest.safeParse(body);
    if (!parsed.success) throw new Error(parsed.error.issues[0].message);
    const document = readTemplateDocument(parsed.data.document);
    const template = await saveTemplate(
      user.id, parsed.data.name ?? document.name, document.config, "creator", "creator",
    );
    return Response.json({ template }, { status: 201 });
  } catch (error) {
    if (error instanceof TemplateNameConflictError) {
      return Response.json({ error: error.message, name: error.templateName }, { status: 409 });
    }
    return Response.json({ error: publicErrorMessage(error, "Unable to import the template.") }, { status: 400 });
  }
}
