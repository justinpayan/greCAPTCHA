import { z } from "zod";

import { studyTemplateConfigSchema, type StudyTemplateConfig } from "@/lib/quiz";

const TEMPLATE_FORMAT = "grecaptcha-test-template";
const TEMPLATE_VERSION = 1;

const portableConfigSchema = studyTemplateConfigSchema.pick({
  modelId: true,
  endpoint: true,
  materialKind: true,
  pdfEngine: true,
  overallTimeLimitSeconds: true,
  randomize: true,
  gradingInstructions: true,
  blocks: true,
}).superRefine(({ blocks }, context) => {
  const seen = new Set<string>();
  blocks.forEach((block, index) => {
    if (seen.has(block.id)) {
      context.addIssue({ code: "custom", path: ["blocks", index, "id"], message: "Card IDs must be unique." });
    }
    seen.add(block.id);
  });
});

export const portableTemplateNameSchema = z.string()
  .trim()
  .min(1, "Give the template a name.")
  .max(120, "Template names are limited to 120 characters.");

const documentSchema = z.strictObject({
  format: z.literal(TEMPLATE_FORMAT),
  version: z.literal(TEMPLATE_VERSION),
  name: portableTemplateNameSchema,
  config: portableConfigSchema,
});

export function readTemplateDocument(value: unknown) {
  if (typeof value !== "object" || value === null || !("format" in value) || value.format !== TEMPLATE_FORMAT) {
    throw new Error("Choose a greCAPTCHA template JSON file.");
  }
  if (!("version" in value) || value.version !== TEMPLATE_VERSION) {
    throw new Error("This template format version is unsupported. Use a version 1 template.");
  }
  const parsed = documentSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue.path.join(".");
    throw new Error(field ? `Invalid template field “${field}”. ${issue.message}` : issue.message);
  }
  return parsed.data;
}

export function createTemplateDocument(name: string, config: StudyTemplateConfig) {
  return readTemplateDocument({ format: TEMPLATE_FORMAT, version: TEMPLATE_VERSION, name, config });
}
