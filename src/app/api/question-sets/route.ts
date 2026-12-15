import { NextResponse } from "next/server";
import { z } from "zod";
import { and, eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { questionSets, studyTemplates, testFolders } from "@/db/schema";
import { type FolderSetup, ownedTestFolder } from "@/lib/test-folders";
import { listQuestionSets } from "@/lib/catalog";
import { enqueueGenerationJob } from "@/lib/jobs";
import { validateOpenRouterKey } from "@/lib/openrouter";
import { assertEndpointAllowed } from "@/lib/llm-endpoints";
import { requireOpenRouterCredential } from "@/lib/openrouter-credentials";
import {
  loadManuscript,
  ManuscriptTooLargeError,
  readManuscriptSource,
} from "@/lib/manuscript-input";
import { applyCodeScope, bundleUpload, loadCodebase, readCodebaseSource } from "@/lib/codebase-input";
import { errorResponseBody } from "@/lib/openrouter-errors";
import { MAX_UPLOAD_BYTES, uploadTooLargeMessage } from "@/lib/uploads";
import { parseAllowlist } from "@/lib/allowlist";
import { requireTestAdministrator } from "@/lib/session";
import { assertSameOrigin } from "@/lib/security";
import {
  apiKeyPayerSchema,
  generationConfigSchema,
  endpointIdSchema,
  materialKindSchema,
  materialUploaderSchema,
  pdfEngineSchema,
} from "@/lib/quiz";
import { getTemplate } from "@/lib/templates";
import { publicErrorMessage } from "@/lib/user-facing-error";
import { manuscriptLabel } from "@/lib/batch-manuscripts";

export const runtime = "nodejs";
export const maxDuration = 300;

/** Saved sets for the start screen's searchable list. */
export async function GET() {
  try {
    const user = await requireTestAdministrator();
    return NextResponse.json({ sets: await listQuestionSets(user.id) });
  } catch (error) {
    const message = publicErrorMessage(error, "Unable to list question sets.");
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

/**
 * Refusal for an upload that is too big to be read, thrown before the body is touched.
 *
 * Carries its own status because 413 is the honest answer and the catch-all below would
 * otherwise report a size problem as a 400 alongside every validation error.
 */
class UploadTooLargeError extends Error {}

/**
 * Reads the multipart form, turning "too big" into something a researcher can act on.
 *
 * Two guards, because the failure has two shapes. `Content-Length` is checked first and is the
 * useful one: it is known before a single byte of body is parsed, so an oversized upload is
 * refused with its actual size named. The parse itself is then wrapped, because a body that
 * arrives without a length header — or is truncated by a proxy in front of this server — reaches
 * `formData()` and fails there, and Next's own "Failed to parse body as FormData" is the cryptic
 * message this exists to replace.
 *
 * The browser checks the file before uploading, so in practice this is the backstop for direct
 * API callers and for a form filled in with an unusually long contributions statement.
 */
async function readUploadForm(request: Request): Promise<FormData> {
  const declared = Number(request.headers.get("content-length"));
  const declaredBytes = Number.isFinite(declared) && declared > 0 ? declared : null;
  if (declaredBytes !== null && declaredBytes > MAX_UPLOAD_BYTES) {
    throw new UploadTooLargeError(uploadTooLargeMessage(declaredBytes));
  }
  try {
    return await request.formData();
  } catch {
    // A declared length that fitted the budget rules truncation out: the body was genuinely
    // malformed, and calling that "too large" would send the researcher after the wrong problem.
    if (declaredBytes !== null) {
      throw new Error(
        "The upload could not be read. Send the form again, and if it keeps failing, re-save the PDF.",
      );
    }
    // No length header, so the size is unknown and truncation is the likely cause — that is the
    // shape a chunked upload past the cap arrives in.
    throw new UploadTooLargeError(uploadTooLargeMessage(null));
  }
}

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const user = await requireTestAdministrator();
    const form = await readUploadForm(request);
    const folderId = z.uuid().optional().parse(form.get("folderId") ?? undefined);
    const inputKey = folderId ? z.uuid().parse(form.get("inputKey")) : undefined;
    const folder = folderId && db.select({ id: testFolders.id }).from(testFolders)
      .where(eq(testFolders.id, folderId)).get() ? ownedTestFolder(folderId, user.id) : null;
    if (folder) {
      const endpoint = folder.setup.endpoint ?? "openrouter";
      assertEndpointAllowed(user.username, endpoint);
      const isCode = folder.setup.materialKind === "code";
      const file = isCode
        ? bundleUpload(await loadCodebase(readCodebaseSource(form), folder.setup.modelId, {
            endpoint, apiKey: await requireOpenRouterCredential(user.id, endpoint),
          }))
        : await loadManuscript(readManuscriptSource(form));
      const created = await enqueueGenerationJob(user.id, file, {
        ...folder.setup,
        folderId: folder.id,
        setName: folderTestName(folder.name, file, isCode),
      }, undefined, inputKey);
      return NextResponse.json(created, { status: 202 });
    }

    // The PDF is checked first, ahead of every other field. A manuscript that is too big is the
    // one problem the researcher has already spent an upload on, and hearing about a mis-set
    // block count instead would send them looking in the wrong place. A linked PDF is only
    // checked for shape here; it is downloaded once everything else has been validated.
    const materialKind = materialKindSchema.parse(form.get("materialKind") ?? "pdf");
    if (folderId && !form.has("folderName")) {
      throw new Error("Test folder not found.");
    }
    const manuscript = materialKind === "pdf" ? readManuscriptSource(form) : null;
    const codebase = materialKind === "code" ? readCodebaseSource(form) : null;

    let contributions = String(form.get("contributions") ?? "").trim();
    const apiKeyPayer = apiKeyPayerSchema.parse(form.get("apiKeyPayer") ?? "creator");
    const materialUploader = materialUploaderSchema.parse(
      form.get("materialUploader") ?? "creator",
    );
    if (apiKeyPayer !== "creator" || materialUploader !== "creator") {
      throw new Error("This workflow must be created as a test-taker invitation.");
    }
    const sourceTemplateId = String(form.get("sourceTemplateId") ?? "").trim() || null;
    if (sourceTemplateId) {
      const template = await getTemplate(sourceTemplateId, user.id);
      if (
        template.apiKeyPayer !== apiKeyPayer ||
        template.materialUploader !== materialUploader
      ) {
        throw new Error("The selected template does not match these workflow choices.");
      }
    }
    const setName = String(form.get("name") ?? "").trim().slice(0, 120);
    if (setName && !folderId) {
      const [duplicateSet, duplicateTemplate] = await Promise.all([
        db
          .select({ id: questionSets.id })
          .from(questionSets)
          .where(
            and(
              eq(questionSets.ownerUserId, user.id),
              sql`lower(${questionSets.name}) = lower(${setName})`,
            ),
          )
          .get(),
        db
          .select({ id: studyTemplates.id })
          .from(studyTemplates)
          .where(
            and(
              eq(studyTemplates.ownerUserId, user.id),
              sql`lower(${studyTemplates.name}) = lower(${setName})`,
            ),
          )
          .get(),
      ]);
      if (duplicateSet || duplicateTemplate) {
        throw new Error(`You already have a test named “${setName}”. Choose a different name.`);
      }
    }
    // OpenRouter, or the institution endpoint the operator assigned this account to.
    const endpoint = endpointIdSchema.parse(form.get("endpoint") ?? "openrouter");
    assertEndpointAllowed(user.username, endpoint);
    const apiKey = await requireOpenRouterCredential(user.id, endpoint);
    await validateOpenRouterKey(apiKey, { requireSafeguards: true, endpoint });
    const modelId = String(form.get("modelId") ?? "").trim();
    const pdfEngine = pdfEngineSchema.parse(form.get("pdfEngine"));
    const overallRaw = String(form.get("overallTimeLimitSeconds") ?? "").trim();
    const overallTimeLimitSeconds = overallRaw
      ? z.number().int().min(30).max(21_600).parse(Number(overallRaw))
      : null;
    // SEB proctoring is timed by the overall limit, as it is for invitations.
    const requireSeb = form.get("requireSeb") === "true";
    if (requireSeb && overallTimeLimitSeconds === null) {
      throw new Error("Set an overall time limit to require Safe Exam Browser.");
    }
    const blocks = generationConfigSchema.parse(
      JSON.parse(String(form.get("blocks") ?? "[]")),
    );

    // No length check at all, in either direction. A statement is passed to the generator as
    // written, so the model's context window is the only ceiling and an over-long one fails with
    // the model's own error rather than one invented here. Blank is allowed too: the generator is
    // told there is no declared scope and covers the whole manuscript.
    if (blocks.reduce((sum, block) => sum + block.count, 0) > 50) {
      throw new Error("A question set may contain at most 50 questions.");
    }
    const takerAllowlist = parseAllowlist(form.get("takerAllowlist"));
    const gradingInstructions = z
      .string()
      .max(20_000, "Grading instructions may be at most 20,000 characters.")
      .parse(String(form.get("gradingInstructions") ?? "").trim());

    let file: File;
    if (codebase) {
      const bundle = await loadCodebase(codebase, modelId, { apiKey, endpoint });
      // Picked files replace any written statement: they are the declared scope.
      const scoped = applyCodeScope(bundle, form);
      if (scoped) contributions = scoped.contributions;
      file = bundleUpload(scoped?.bundle ?? bundle);
    } else {
      file = await loadManuscript(manuscript!);
    }
    const setup: FolderSetup = {
      materialKind,
      endpoint,
      sourceTemplateId: folderId ? null : sourceTemplateId,
      apiKeyPayer,
      materialUploader,
      credentialOwnerUserId: user.id,
      contributions,
      modelId,
      pdfEngine,
      randomize: false,
      overallTimeLimitSeconds,
      gradingInstructions,
      blocks,
      takerAllowlist,
      requireSeb,
    };
    const folderName = String(form.get("folderName") ?? "").trim().slice(0, 100) ||
      (materialKind === "code" ? "Codebase batch" : "Report batch");
    if (folderId) {
      db.insert(testFolders).values({
        id: folderId, ownerUserId: user.id, name: folderName,
        setupJson: JSON.stringify(setup), createdAt: new Date().toISOString(),
      }).onConflictDoNothing().run();
      ownedTestFolder(folderId, user.id);
    }
    const created = await enqueueGenerationJob(user.id, file, {
      ...setup, folderId,
      setName: folderId ? folderTestName(folderName, file, materialKind === "code") : setName,
    }, apiKey, inputKey);
    return NextResponse.json(created, { status: 202 });
  } catch (error) {
    // 413 for a size refusal, so a caller that is not this app's own form can tell an upload
    // that was too big apart from a form that was filled in wrongly.
    const status =
      error instanceof UploadTooLargeError || error instanceof ManuscriptTooLargeError ? 413 : 400;
    return NextResponse.json(errorResponseBody(error, "Question generation failed."), { status });
  }
}

function folderTestName(folderName: string, file: File, isCode: boolean) {
  const title = isCode ? file.name.replace(/\.zip$/i, "") : manuscriptLabel({ file });
  return `${folderName} — ${title}`.slice(0, 120);
}
