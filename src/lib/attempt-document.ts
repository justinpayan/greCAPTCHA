import { z } from "zod";

import { draftAnswerSchema } from "@/lib/quiz";

export const ATTEMPT_FORMAT = "grecaptcha-test-attempt";
export const participantLabelSchema = z.string().trim().max(120);

const milliseconds = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const criterionMarkSchema = z.object({
  criterionIndex: z.number().int().min(0),
  awarded: z.number().min(0).max(100),
  justification: z.string(),
  spans: z.array(z.object({ start: milliseconds, end: milliseconds })),
});

export const attemptEntrySchema = z.object({
  questionId: z.string().min(1),
  answer: draftAnswerSchema.nullable(),
  disposition: z.enum(["answered", "unanswered", "skipped", "timed_out"]),
  durationMs: milliseconds.optional(),
  firstInteractionMs: milliseconds.optional(),
  firstInteractionAt: z.iso.datetime({ offset: true }).optional(),
  grade: z.object({
    score: z.number().min(0).max(100),
    folderRubricVersion: z.number().int().positive().optional(),
    feedback: z.string().optional(),
    criteria: z.array(criterionMarkSchema).optional(),
  }).optional(),
});

const attemptDocumentSchema = z.object({
  format: z.literal(ATTEMPT_FORMAT),
  version: z.literal(1),
  status: z.enum(["ungraded", "graded"]),
  participantLabel: participantLabelSchema.optional(),
  answers: z.array(attemptEntrySchema).min(1),
});

export type AttemptDocument = z.infer<typeof attemptDocumentSchema>;
export type AttemptEntry = z.infer<typeof attemptEntrySchema>;

export function parseAttemptDocument(value: unknown): AttemptDocument {
  if (typeof value !== "object" || value === null || !("format" in value) || value.format !== ATTEMPT_FORMAT) {
    throw new Error("Choose a greCAPTCHA test attempt JSON document.");
  }
  if (!("version" in value) || value.version !== 1) {
    throw new Error("This test attempt document version is unsupported. Use version 1.");
  }
  const parsed = attemptDocumentSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`Invalid attempt field ${issue.path.join(".") || "document"}. ${issue.message}`);
  }
  return parsed.data;
}
