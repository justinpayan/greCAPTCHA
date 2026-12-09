import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { attempts, jobs, questionSets, testFolders } from "@/db/schema";
import { queueJobFileDeletions, runFileCleanup } from "@/lib/account-deletion";
import type { AttemptOcrPayload, ScanImportResult } from "@/lib/attempt-ocr";
import { deleteTestFolder } from "@/lib/catalog";
import type { GenerationJobPayload } from "@/lib/generation";
import { enqueueAttemptScan, enqueueGradingJob, queueFolderRubricJobs, wakeJobWorker } from "@/lib/jobs";
import { assertEndpointAllowed } from "@/lib/llm-endpoints";
import { requireOpenRouterCredential } from "@/lib/openrouter-credentials";
import { decodeJobError, errorResponseBody } from "@/lib/openrouter-errors";
import {
  activeFixedRubric, endpointOf, fixedRubricProblems, fixedRubricSchema, isFreeResponseBlock,
} from "@/lib/quiz";
import { assertSameOrigin } from "@/lib/security";
import { requireTestAdministrator } from "@/lib/session";
import { type FolderActivity, ownedTestFolder } from "@/lib/test-folders";
import { MAX_PDF_BYTES, MAX_UPLOAD_BYTES, uploadTooLargeMessage } from "@/lib/uploads";
import { publicErrorMessage } from "@/lib/user-facing-error";

export const runtime = "nodejs";

type Context = { params: Promise<{ id: string }> };
const actionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("saveRubrics"), version: z.number().int().nonnegative(),
    edits: z.array(z.object({
      id: z.string(), rubricPrompt: z.string().max(20_000).optional(), fixedRubric: fixedRubricSchema.optional(),
      modelWrittenRubric: z.boolean().optional(),
    })).max(50),
  }),
  z.object({ action: z.literal("grade"), regrade: z.boolean(), version: z.number().int().nonnegative() }),
  z.object({ action: z.literal("match"), jobId: z.uuid(), questionSetId: z.uuid() }),
  z.object({ action: z.literal("discardScan"), jobId: z.uuid() }),
]);

export async function GET(_request: Request, { params }: Context) {
  try {
    const user = await requireTestAdministrator();
    const { id } = await params;
    const folder = ownedTestFolder(id, user.id);
    const children = db.select({ id: attempts.id, name: questionSets.name }).from(attempts)
      .innerJoin(questionSets, eq(questionSets.id, attempts.questionSetId))
      .where(and(eq(questionSets.folderId, id), eq(questionSets.ownerUserId, user.id))).all();
    const names = new Map(children.map((child) => [child.id, child.name]));
    const reports = new Map(db.select({ id: questionSets.id, name: questionSets.name }).from(questionSets)
      .where(and(eq(questionSets.folderId, id), eq(questionSets.ownerUserId, user.id))).all()
      .map((set) => [set.id, set.name]));
    const rows = db.select({
      id: jobs.id, type: jobs.type, status: jobs.status, error: jobs.error, attemptId: jobs.attemptId,
      progressCurrent: jobs.progressCurrent, progressTotal: jobs.progressTotal,
      payload: sql<string>`case when ${jobs.type} = 'grading' then '{}' else ${jobs.payloadJson} end`,
      reviewIssues: sql<string | null>`case when ${jobs.type} = 'attempt_ocr'
        then json_extract(${jobs.resultJson}, '$.review.issues') end`,
      matchReview: sql<string | null>`case when ${jobs.type} = 'attempt_ocr'
        then json_extract(${jobs.resultJson}, '$.matchReview') end`,
    }).from(jobs).where(and(eq(jobs.folderId, id), eq(jobs.ownerUserId, user.id)))
      .orderBy(desc(jobs.createdAt)).all();
    const latestGradeByAttempt = new Set<string>();
    const activity: FolderActivity = {
      rubricVersion: folder.rubricVersion,
      hasRubrics: folder.setup.blocks.some(isFreeResponseBlock),
      jobs: [],
    };
    for (const job of rows) {
      let name: string;
      let questionSetId: string | undefined;
      let review: string | undefined;
      let matchReview = false;
      if (job.type === "folder_generation") {
        const payload = JSON.parse(job.payload) as GenerationJobPayload;
        name = payload.fileName;
        questionSetId = payload.questionSetId;
      } else if (job.type === "folder_rubric") {
        const payload = JSON.parse(job.payload) as { questionSetId: string; snapshot: { blockVersions?: Record<string, number> } };
        if (!Object.entries(payload.snapshot.blockVersions ?? {}).some(([blockId, version]) =>
          folder.setup.rubricVersions?.[blockId] === version)) continue;
        name = reports.get(payload.questionSetId) ?? "Test rubric";
      } else if (job.type === "attempt_ocr") {
        const payload = JSON.parse(job.payload) as AttemptOcrPayload;
        name = payload.scanName ?? "Scan";
        questionSetId = payload.questionSetId || undefined;
        if (job.matchReview) {
          matchReview = true;
          const { code, title, reason } = JSON.parse(job.matchReview) as Extract<ScanImportResult, { matchReview: unknown }>["matchReview"];
          review = [reason, title && `Read title: ${title}`, code && `Read code: ${code}`].filter(Boolean).join(" ");
        } else if (job.reviewIssues) {
          review = (JSON.parse(job.reviewIssues) as string[]).join(" ");
        }
      } else {
        if (!job.attemptId || latestGradeByAttempt.has(job.attemptId)) continue;
        latestGradeByAttempt.add(job.attemptId);
        name = names.get(job.attemptId) ?? "Attempt";
      }
      activity.jobs.push({
        id: job.id, type: job.type, name, questionSetId, status: job.status,
        progressCurrent: job.progressCurrent, progressTotal: job.progressTotal,
        ...decodeJobError(job.status === "failed" ? job.error : null),
        review, matchReview,
      });
    }
    return Response.json(activity);
  } catch (error) {
    return Response.json({ error: publicErrorMessage(error, "Unable to load the test folder.") }, { status: 404 });
  }
}

export async function POST(request: Request, { params }: Context) {
  try {
    assertSameOrigin(request);
    const user = await requireTestAdministrator();
    const { id } = await params;
    const folder = ownedTestFolder(id, user.id);
    const endpoint = endpointOf(folder.setup);
    assertEndpointAllowed(user.username, endpoint);
    if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
      if (Number(request.headers.get("content-length")) > MAX_UPLOAD_BYTES) {
        return Response.json({ error: uploadTooLargeMessage(null) }, { status: 413 });
      }
      const file = (await request.formData()).get("file");
      if (!(file instanceof File) || !file.name.toLowerCase().endsWith(".pdf")) {
        throw new Error("Choose a completed test printout as a PDF.");
      }
      if (file.size > MAX_PDF_BYTES) return Response.json({ error: uploadTooLargeMessage(file.size) }, { status: 413 });
      const bytes = Buffer.from(await file.arrayBuffer());
      if (bytes.subarray(0, 5).toString("ascii") !== "%PDF-") throw new Error("The selected file is not a valid PDF.");
      await requireOpenRouterCredential(user.id, endpoint);
      return Response.json(enqueueAttemptScan(user.id, "", 0, bytes, undefined, {
        id, scanName: file.name.slice(0, 250),
      }), { status: 202 });
    }
    const action = actionSchema.safeParse(await request.json());
    if (!action.success) throw new Error("Check the rubric or folder action and try again.");
    const body = action.data;
    if (body.action === "saveRubrics") {
      if (body.version !== folder.rubricVersion) throw new Error("The folder rubric changed. Refresh before saving.");
      const edits = new Map(body.edits.map((edit) => [edit.id, edit]));
      const version = folder.rubricVersion + 1;
      const rubricVersions: Record<string, number> = Object.assign(Object.create(null), folder.setup.rubricVersions);
      const regenerate: Record<string, number> = Object.create(null);
      let hasChanges = false;
      const blocks = folder.setup.blocks.map((block) => {
        const edit = edits.get(block.id);
        if (!edit || !isFreeResponseBlock(block)) return block;
        const next = { ...block };
        if (edit.fixedRubric !== undefined) next.fixedRubric = edit.fixedRubric;
        if (edit.modelWrittenRubric !== undefined) next.modelWrittenRubric = edit.modelWrittenRubric;
        if (edit.rubricPrompt !== undefined && edit.rubricPrompt.trim() !== block.rubricPrompt.trim()) {
          next.rubricPrompt = edit.rubricPrompt.trim();
        }
        if (isDeepStrictEqual(block, next)) return block;
        const previousFixed = activeFixedRubric(block);
        const fixed = activeFixedRubric(next);
        if (next.modelWrittenRubric === false && !fixed) throw new Error("Create a fixed rubric before saving.");
        if (fixed) {
          const problems = fixedRubricProblems(fixed);
          if (problems.length) throw new Error(problems.join(" "));
        }
        hasChanges = true;
        const gradingChanged = fixed || previousFixed
          ? !isDeepStrictEqual(previousFixed, fixed)
          : next.rubricPrompt !== block.rubricPrompt;
        if (gradingChanged) {
          rubricVersions[block.id] = version;
          if (!fixed) regenerate[block.id] = version;
        }
        return next;
      });
      if (!hasChanges) return Response.json({ rubricVersion: folder.rubricVersion });
      if (Object.keys(regenerate).length) await requireOpenRouterCredential(user.id, endpoint);
      db.transaction(() => {
        const changed = db.update(testFolders).set({
          setupJson: JSON.stringify({ ...folder.setup, blocks, rubricVersions }), rubricVersion: version,
        }).where(and(eq(testFolders.id, id), eq(testFolders.ownerUserId, user.id),
          eq(testFolders.rubricVersion, body.version))).run();
        if (!changed.changes) throw new Error("The folder rubric changed. Refresh before saving.");
        if (Object.keys(regenerate).length) {
          queueFolderRubricJobs(id, user.id, { version, blocks, blockVersions: regenerate });
        }
      }, { behavior: "immediate" });
      return Response.json({ rubricVersion: version });
    }
    if (body.action === "grade") {
      if (body.version !== folder.rubricVersion) throw new Error("The folder rubric changed. Refresh before grading.");
      await requireOpenRouterCredential(user.id, endpoint);
      const eligible = db.select({ id: attempts.id, status: attempts.status }).from(attempts)
        .innerJoin(questionSets, eq(questionSets.id, attempts.questionSetId))
        .where(and(eq(questionSets.folderId, id), eq(questionSets.ownerUserId, user.id),
          inArray(attempts.status, body.regrade ? ["submitted", "graded"] : ["submitted"]))).all();
      for (const attempt of eligible) {
        await enqueueGradingJob(attempt.id, { credentialOwnerUserId: user.id }, {
          regrade: attempt.status === "graded",
          folder: { id, rubric: {
            version: folder.rubricVersion, blocks: folder.setup.blocks, blockVersions: folder.setup.rubricVersions,
          } },
        });
      }
      return Response.json({ count: eligible.length }, { status: 202 });
    }
    db.transaction(() => {
      const job = db.select().from(jobs).where(and(
        eq(jobs.id, body.jobId), eq(jobs.folderId, id), eq(jobs.ownerUserId, user.id),
        eq(jobs.type, "attempt_ocr"), inArray(jobs.status, ["completed", "failed"]),
      )).get();
      const result = job?.resultJson && JSON.parse(job.resultJson) as ScanImportResult;
      if (!job || (result && "attemptId" in result)) throw new Error("Scan review not found.");
      if (body.action === "discardScan") {
        queueJobFileDeletions([job]);
        db.delete(jobs).where(eq(jobs.id, job.id)).run();
        return;
      }
      const set = db.select().from(questionSets).where(and(
        eq(questionSets.id, body.questionSetId), eq(questionSets.folderId, id), eq(questionSets.ownerUserId, user.id),
      )).get();
      if (!set) throw new Error("Test not found in this folder.");
      const payload = JSON.parse(job.payloadJson) as AttemptOcrPayload;
      db.update(jobs).set({
        payloadJson: JSON.stringify({
          ...payload, questionSetId: set.id, questionRevision: set.questionRevision, scanModelId: undefined,
        }),
        status: "queued", error: null, resultJson: null, runCount: 0, completedAt: null, leaseUntil: null,
      }).where(eq(jobs.id, job.id)).run();
    }, { behavior: "immediate" });
    if (body.action === "discardScan") runFileCleanup();
    else wakeJobWorker();
    return Response.json({ ok: true });
  } catch (error) {
    return Response.json(errorResponseBody(error, "Unable to update the test folder."), { status: 400 });
  }
}

export async function DELETE(request: Request, { params }: Context) {
  try {
    assertSameOrigin(request);
    const user = await requireTestAdministrator();
    deleteTestFolder((await params).id, user.id);
    return Response.json({ ok: true });
  } catch (error) {
    return Response.json({ error: publicErrorMessage(error, "Unable to delete the test folder.") }, { status: 400 });
  }
}
