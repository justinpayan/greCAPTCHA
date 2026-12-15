import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ user: null as null | { id: string; username: string } }));
vi.mock("@/lib/session", () => ({
  currentUser: async () => session.user,
  requireTestAdministrator: async () => session.user,
}));
vi.mock("next/headers", () => ({
  cookies: async () => new Map(),
  headers: async () => new Headers({ "x-rc-request-path": "/api/attempts/x" }),
}));

import { db } from "@/db";
import { conferenceSubmissions, questionSets } from "@/db/schema";
import { registerAccount } from "@/lib/accounts";
import { requireOpenAttempt } from "@/lib/attempt-access";
import { getOrCreateTakerAttempt } from "@/lib/attempts";
import { resetAttempt, setQuestionSetOverallLimit } from "@/lib/catalog";
import { proctoredAttempt } from "@/lib/seb";

process.env.SEB_PUBLIC_ORIGIN = "https://exam.example";

function insertSet(ownerUserId: string, requireSeb: boolean) {
  const id = randomUUID();
  const shareToken = randomUUID();
  db.insert(questionSets).values({
    id,
    ownerUserId,
    paperName: "paper.pdf",
    contributions: "",
    modelId: "fixture/model",
    pdfEngine: "native",
    overallTimeLimitSeconds: 1800,
    configJson: "[]",
    questionsJson: JSON.stringify([{
      id: "q1", type: "free_response", prompt: "Explain.", rubric: "Any.", points: 1,
    }]),
    shareToken,
    requireSeb,
    createdAt: new Date().toISOString(),
  }).run();
  return { id, shareToken };
}

it("proctors share-link takers of a pre-generated SEB set without an invitation", async () => {
  const owner = await registerAccount({ username: "seb-owner", password: "fixture password" });
  const taker = await registerAccount({ username: "seb-taker", password: "fixture password" });
  const proctoredSet = insertSet(owner.id, true);
  const openSet = insertSet(owner.id, false);

  const { attemptId } = await getOrCreateTakerAttempt(proctoredSet.shareToken, taker);
  const row = proctoredAttempt(attemptId);
  expect(row).toMatchObject({
    templateId: null,
    administratorUserId: owner.id,
    takerUserId: taker.id,
    questionSetId: proctoredSet.id,
    apiKeyPayer: "creator",
  });
  // Returning to the link reuses the attempt and its submission.
  expect((await getOrCreateTakerAttempt(proctoredSet.shareToken, taker)).attemptId).toBe(attemptId);
  expect(db.select().from(conferenceSubmissions)
    .where(eq(conferenceSubmissions.questionSetId, proctoredSet.id)).all()).toHaveLength(1);

  // Outside SEB the taker cannot work on it.
  session.user = taker;
  await expect(requireOpenAttempt(attemptId)).rejects.toThrow("Safe Exam Browser");

  // An ordinary set is untouched.
  const open = await getOrCreateTakerAttempt(openSet.shareToken, taker);
  expect(proctoredAttempt(open.attemptId)).toBeUndefined();
  await expect(requireOpenAttempt(open.attemptId)).resolves.toBeUndefined();

  // The SEB clock depends on the limit, so it cannot be removed; a new limit is fine.
  await expect(setQuestionSetOverallLimit(proctoredSet.id, null, owner.id))
    .rejects.toThrow("needs an overall time limit");
  await expect(setQuestionSetOverallLimit(proctoredSet.id, 2400, owner.id))
    .resolves.toMatchObject({ overallTimeLimitSeconds: 2400 });
  await expect(setQuestionSetOverallLimit(openSet.id, null, owner.id))
    .resolves.toMatchObject({ overallTimeLimitSeconds: null });

  // Resetting the attempt clears its exam clock so the rerun does not start already over.
  db.update(conferenceSubmissions).set({
    setupEndsAt: 1, examStartedAt: 1, lastCheckInAt: 1, disqualification: "outage",
  }).where(eq(conferenceSubmissions.attemptId, attemptId)).run();
  await resetAttempt(attemptId, owner.id);
  expect(proctoredAttempt(attemptId)).toMatchObject({
    setupEndsAt: null, examStartedAt: null, lastCheckInAt: null, disqualification: null,
  });
});
