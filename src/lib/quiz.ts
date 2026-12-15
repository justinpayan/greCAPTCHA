import { z } from "zod";

export const pdfEngines = ["cloudflare-ai", "mistral-ocr", "native"] as const;
export const pdfEngineSchema = z.enum(pdfEngines);
export type PdfEngine = z.infer<typeof pdfEngineSchema>;

export const apiKeyPayers = ["creator", "taker"] as const;
export const apiKeyPayerSchema = z.enum(apiKeyPayers);
export type ApiKeyPayer = z.infer<typeof apiKeyPayerSchema>;

/** What questions are generated from: a manuscript PDF, or a code repository. */
export const materialKinds = ["pdf", "code"] as const;
export const materialKindSchema = z.enum(materialKinds);
export type MaterialKind = z.infer<typeof materialKindSchema>;

/**
 * The model endpoint a test's requests go to: "openrouter", or the ID of an institution group the
 * operator configured (see `llm-endpoints.ts`). Model IDs are the endpoint's own, so a test keeps
 * the endpoint it was made with.
 */
export const endpointIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Unknown model endpoint.");

/** A stored value's endpoint, reading an absent one as the OpenRouter every older one used. */
export function endpointOf(value: { endpoint?: string | null } | null | undefined): string {
  return value?.endpoint || "openrouter";
}

/** Where in a codebase a question draws on: a file and a line range, both 1-based and inclusive. */
export type SourceLocation = { path: string; startLine: number; endLine: number };
export const MAX_SUPPORTING_SOURCE_LOCATIONS = 4;

export const materialUploaders = ["creator", "taker"] as const;
export const materialUploaderSchema = z.enum(materialUploaders);
export type MaterialUploader = z.infer<typeof materialUploaderSchema>;

export const DEFAULT_FILL_PROMPT = `Generate fill-in-the-blank questions that verify how well a claimed author understands the submitted manuscript.

Ask only questions the author should reasonably answer given their stated contributions. Questions should be difficult for someone who does not understand the work but straightforward for someone who does. Require conceptual understanding rather than calculations. Do not make answers discoverable through obvious keyword searches, context clues, common sense, grammar, or whether a word appears in the paper. Every blank must have one objectively correct word or short phrase. Multiple blanks are allowed. Use "a/an" where needed to avoid telegraphing an answer. Distractors must fit grammatically and be plausible but objectively wrong.`;

export const DEFAULT_FREE_RESPONSE_PROMPT = `Generate free-response questions that verify the author's conceptual understanding of the manuscript in areas connected to their stated contributions.

Questions should be difficult for someone who did not contribute to or deeply understand the work, but answerable without calculations by a genuine contributor. Avoid requests that can be answered by copying a sentence from the paper.`;

export const DEFAULT_FREE_RESPONSE_RUBRIC_PROMPT = `For each question, construct an objective 100-point rubric with explicit criteria, point allocations, and guidance about what evidence earns full, partial, or no credit. Allow substantively equivalent wording and multiple valid explanations where appropriate. The rubric must support consistent grading without requiring exact phrasing.`;

export const DEFAULT_MULTIPLE_CHOICE_PROMPT = `Generate multiple-choice questions that test whether a claimed author can recognise subtly incorrect statements about their own manuscript.

Each question presents a specific claim about the paper's methods, results, or design decisions. Exactly one option must accurately state what the paper reports; every other option must be a plausible but objectively false variant of it. Perturb a value, a referent, or an attribution, never a qualitative direction, which is too easy to spot. Never perturb something the paper restates elsewhere, and never let an option be checked by matching a single keyword. Options must be mutually exclusive, similar in length and specificity, and grammatically consistent with the question. Someone who understands the work should recognise the correct option immediately; someone who does not should have to verify every option against the paper.`;

/**
 * A rubric fixed in advance for every question a free-response card generates: the summary shown
 * to the participant, its performance levels (the table's columns, each worth a share of a
 * criterion's points), and its criteria (the rows, with one description per level).
 *
 * Deliberately permissive, so a rubric mid-edit still autosaves; `fixedRubricProblems` says what
 * must be fixed before it can generate questions.
 */
const fixedRubricLevelDraft = z.object({ label: z.string(), percent: z.number().min(0).max(100) });
const fixedRubricCriterionDraft = z.object({
  criterion: z.string().default(""),
  description: z.string().default(""),
  points: z.number().min(0).max(100),
  descriptions: z.array(z.string()),
});

// A generated rubric can produce a starting table that needs editing before it fits the
// manual editor's publishing limits. A saved inactive draft keeps that original content.
export const fixedRubricEditDraftSchema = z.object({
  summary: z.string().default(""),
  levels: z.array(fixedRubricLevelDraft).min(1),
  criteria: z.array(fixedRubricCriterionDraft),
  gradingNote: z.string().default(""),
});

export const fixedRubricSchema = z.preprocess(
  upgradeLegacyFixedRubric,
  fixedRubricEditDraftSchema.extend({
    summary: z.string().max(2_000).default(""),
    levels: z
      .array(fixedRubricLevelDraft.extend({ label: z.string().max(40) }))
      .min(1)
      .max(6),
    criteria: z
      .array(
        fixedRubricCriterionDraft.extend({
          description: z.string().max(1_000).default(""),
          /** One per level, in the same order as `levels`. */
          descriptions: z.array(z.string().max(1_000)).max(6),
        }),
      )
      .min(1)
      .max(10),
    /** A rule spanning the criteria, e.g. when one failure voids the whole answer. */
    gradingNote: z.string().max(2_000).default(""),
  }),
);
export type FixedRubric = z.infer<typeof fixedRubricSchema>;

/** The Full/Half/None rubrics saved before levels were editable, in today's shape. */
function upgradeLegacyFixedRubric(value: unknown): unknown {
  if (typeof value !== "object" || value === null || "levels" in value) return value;
  const legacy = value as { criteria?: unknown };
  if (!Array.isArray(legacy.criteria)) return value;
  return {
    ...value,
    levels: [
      { label: "Full", percent: 100 },
      { label: "Half", percent: 50 },
      { label: "None", percent: 0 },
    ],
    criteria: legacy.criteria.map((entry: unknown) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
      const { full, half, none, ...criterion } = entry as Record<string, unknown>;
      return {
        ...criterion,
        descriptions: [full, half, none].map((text) => String(text ?? "")),
      };
    }),
  };
}

/** Points a criterion awards at each level, in level order, to one decimal place. */
export function levelPoints(rubric: Pick<FixedRubric, "levels">, points: number): number[] {
  return rubric.levels.map((level) => Math.round(points * level.percent * 10) / 1000);
}

/** What stops a fixed rubric from generating questions; empty when it is ready. */
export function fixedRubricProblems(rubric: FixedRubric): string[] {
  const problems: string[] = [];
  const percents = rubric.levels.map((level) => level.percent);
  if (new Set(percents).size !== percents.length) {
    problems.push("Give every level a different share of the points.");
  }
  if (!percents.includes(100)) problems.push("One level must award 100% of a criterion's points.");
  if (rubric.criteria.some((criterion) => !criterion.criterion.trim())) {
    problems.push("Fill in every criterion.");
  }
  if (rubric.criteria.some((criterion) => !(criterion.points > 0))) {
    problems.push("Give every criterion more than 0 points.");
  }
  const total = rubric.criteria.reduce((sum, criterion) => sum + criterion.points, 0);
  if (Math.abs(total - 100) > 1e-9) {
    problems.push(`The criteria must total 100 points; they total ${total}.`);
  }
  return problems;
}

const blockBase = {
  id: z.string().min(1).max(100),
  // Researcher-facing label for the card, e.g. "Planted error". Never shown to the
  // participant; snapshotted onto each answer row so exports can group by family.
  name: z.string().max(80).default(""),
  count: z.number().int().min(1).max(30),
  candidatePoolSize: z.number().int().min(1),
  prompt: z.string().min(20).max(20_000),
  // Warm-up items are graded and reviewed but excluded from the overall score.
  warmup: z.boolean().default(false),
};

const freeResponseRubricFields = {
  rubricPrompt: z.string().max(20_000).default(""),
  fixedRubric: fixedRubricSchema.optional(),
  // Keep the fixed rubric available when the author switches back.
  modelWrittenRubric: z.boolean().optional(),
};

export const questionBlockSchema = z
  .preprocess(
    (value) => {
      if (
        typeof value === "object" &&
        value !== null &&
        !("candidatePoolSize" in value) &&
        "count" in value
      ) {
        return { ...value, candidatePoolSize: value.count };
      }
      return value;
    },
    z.discriminatedUnion("type", [
      z.object({
        ...blockBase,
        type: z.literal("fill_blank"),
        distractorsPerBlank: z.number().int().min(0).max(10),
      }),
      z.object({
        ...blockBase,
        type: z.literal("free_response"),
        ...freeResponseRubricFields,
      }),
      z.object({
        ...blockBase,
        type: z.literal("fixed_free_response"),
        count: z.literal(1).default(1),
        candidatePoolSize: z.literal(1).default(1),
        prompt: z.string().max(20_000),
        ...freeResponseRubricFields,
      }),
      z.object({
        ...blockBase,
        type: z.literal("multiple_choice"),
        optionsPerQuestion: z.number().int().min(2).max(10),
      }),
    ]),
  )
  .superRefine((block, context) => {
    if (block.candidatePoolSize < block.count) {
      context.addIssue({
        code: "custom",
        path: ["candidatePoolSize"],
        message: "Candidate pool size must be at least the number of questions.",
      });
    }
  });

export function isFreeResponseBlock(
  block: QuestionBlockConfig,
): block is Extract<QuestionBlockConfig, { type: "free_response" | "fixed_free_response" }> {
  return block.type === "free_response" || block.type === "fixed_free_response";
}

/** The fixed rubric a card grades on: none when it has none, or has set it aside. */
export function activeFixedRubric(block: QuestionBlockConfig): FixedRubric | undefined {
  if (!isFreeResponseBlock(block) || block.modelWrittenRubric) return undefined;
  return block.fixedRubric;
}

export const generationConfigSchema = z
  .array(questionBlockSchema)
  .min(1)
  .max(20)
  .superRefine((blocks, context) => {
    // Checked here rather than on the card, so an unfinished rubric still autosaves.
    blocks.forEach((block, index) => {
      const label = block.name.trim() || `card ${index + 1}`;
      if (block.type === "fixed_free_response" && !block.prompt.trim()) {
        context.addIssue({
          code: "custom",
          path: [index, "prompt"],
          message: `Enter question text for ${label}.`,
        });
      }
      const rubric = activeFixedRubric(block);
      if (!rubric) return;
      const problems = fixedRubricProblems(rubric);
      if (problems.length) {
        context.addIssue({
          code: "custom",
          path: [index, "fixedRubric"],
          message: `The fixed rubric of ${label} is not finished: ${problems.join(" ")}`,
        });
      }
    });
  });
export type QuestionBlockConfig = z.infer<typeof questionBlockSchema>;

/**
 * The researcher's instructions for one card as a single block of text for the generator. A
 * free-response card's rubric prompt follows its question prompt, each under its own heading;
 * a card without one keeps the original single heading.
 */
export function generationInstructions(block: QuestionBlockConfig): string {
  if (block.type !== "free_response" || !block.rubricPrompt.trim()) {
    return `User-authored generation instructions:\n${block.prompt}`;
  }
  return `Question generation instructions:\n${block.prompt}\n\nRubric generation instructions:\n${block.rubricPrompt}`;
}

/**
 * Everything on the generation screen except the PDF and the contribution statement, so
 * one template runs across every participant's manuscript.
 *
 * Deliberately more permissive than `generationConfigSchema`: a draft is autosaved while
 * the screen is mid-edit, and an empty card list or an unchosen model must not make the
 * save fail. The stricter schema still gates generation itself.
 */
export const studyTemplateConfigSchema = z.object({
  /** Keeps creator-paid SEB invitations as invitations if proctoring is later disabled. */
  invitation: z.boolean().optional(),
  requireSeb: z.boolean().optional(),
  /** Absent on configurations saved before codebases were supported, which were all PDFs. */
  materialKind: materialKindSchema.optional(),
  /** Absent on configurations saved before institution endpoints existed, which all used OpenRouter. */
  endpoint: endpointIdSchema.optional(),
  modelId: z.string().max(200).default(""),
  pdfEngine: pdfEngineSchema.default("native"),
  blocks: z.array(questionBlockSchema).max(20).default([]),
  randomize: z.boolean().default(false),
  /**
   * Budget for the whole set in seconds, or null for none. Once it is spent no further question
   * is served. The form collects whole minutes.
   */
  overallTimeLimitSeconds: z.number().int().min(30).max(21_600).nullable().default(null),
  /**
   * Free-text instructions sent with every free-response grading request. Empty for none;
   * absent on a configuration saved before they existed, which the form fills with the defaults.
   */
  gradingInstructions: z.string().max(20_000).optional(),
});
export type StudyTemplateConfig = z.infer<typeof studyTemplateConfigSchema>;

/** A configuration's material kind, reading an absent one as the PDF every older one was. */
export function materialKindOf(config: { materialKind?: MaterialKind | null }): MaterialKind {
  return config.materialKind ?? "pdf";
}

export type QuestionSetListEntry = {
  id: string;
  /** Empty when the set was never named; `label` is what to display. */
  name: string;
  label: string;
  paperName: string;
  modelId: string;
  questionCount: number;
  attemptCount: number;
  createdAt: string;
};

/**
 * A saved set's contents, readable without creating an attempt.
 *
 * Researcher-facing, like `AttemptOutline`: it carries card names and generated descriptions, so
 * it must never reach a participant screen. Unlike the outline it has no answered state and no
 * participant link, because no attempt is involved.
 */
export type QuestionSetOverviewItem = {
  position: number;
  questionId: string;
  type: StoredQuestion["type"];
  blockName: string;
  description: string;
  warmup: boolean;
  /**
   * The whole stored question, answer key included, for the expanded view.
   *
   * Nothing is withheld because nothing can be: this endpoint is behind the password, and the
   * point of reading a bank before a session (§8.4) is to check the keys, the distractors and the
   * rubrics — which is exactly what a participant-facing payload strips out.
   */
  question: StoredQuestion;
};

export type QuestionSetOverview = {
  id: string;
  testCode?: string;
  questionRevision: number;
  /** Empty when the set was never named; `label` is what to display. */
  name: string;
  label: string;
  paperName: string;
  modelId: string;
  pdfEngine: string;
  /** Absent means a PDF. */
  materialKind?: MaterialKind;
  overallTimeLimitSeconds: number | null;
  /** Share-link takers sit the test in Safe Exam Browser. */
  requireSeb?: boolean;
  attemptCount: number;
  createdAt: string;
  takerAllowlist: string[] | null;
  /** The workflow the set was created under, for its colour-coded tag. */
  apiKeyPayer: ApiKeyPayer;
  materialUploader: MaterialUploader;
  items: QuestionSetOverviewItem[];
};

export type AttemptListEntry = {
  disqualification?: string;
  id: string;
  questionSetId: string;
  setLabel: string;
  paperName: string;
  /** Whether the test was generated from a manuscript PDF or a codebase. */
  materialKind: MaterialKind;
  /** Account taking this independently stored response. */
  takerUsername: string | null;
  imported?: boolean;
  status: string;
  score: number | null;
  randomize: boolean;
  /** False while the participant link is closed, so a mailed link cannot be started early. */
  linkEnabled: boolean;
  answeredCount: number;
  totalQuestions: number;
  createdAt: string;
  completedAt: string | null;
};

export type CreatedTestEntry = {
  id: string;
  apiKeyPayer: ApiKeyPayer;
  materialUploader: MaterialUploader;
  /** Whether the test is generated from a manuscript PDF or a codebase. */
  materialKind: MaterialKind;
  name: string;
  modelId: string;
  questionCount: number;
  invitationEnabled: boolean;
  invitationPath: string | null;
  createdAt: string;
  takerAllowlist: string[] | null;
  attempts: (AttemptListEntry & { deletesSet: boolean })[];
  children?: { id: string; name: string }[];
};

/**
 * Taker-side workflows and explicitly marked SEB workflows are invitations. Creator-paid,
 * creator-uploaded configurations otherwise remain reusable question configurations.
 */
export function isInvitationTemplate(template: {
  apiKeyPayer: ApiKeyPayer | string;
  materialUploader: MaterialUploader | string;
  invitation?: boolean;
  config?: { invitation?: boolean; requireSeb?: boolean };
}) {
  return template.apiKeyPayer !== "creator" || template.materialUploader !== "creator" ||
    template.invitation === true || template.config?.invitation === true || template.config?.requireSeb === true;
}

export type StudyTemplateSummary = {
  invitation?: boolean;
  id: string;
  name: string;
  apiKeyPayer: ApiKeyPayer;
  materialUploader: MaterialUploader;
  invitationShareToken: string | null;
  updatedAt: string;
};

/** Full researcher-facing configuration for reviewing an invitation before participants use it. */
export type InvitationTemplateOverview = StudyTemplateSummary & {
  materialFileName: string | null;
  materialContributions: string | null;
  takerAllowlist: string[] | null;
  config: StudyTemplateConfig;
};

const generatedBlankSchema = z.object({
  id: z.string().min(1),
  answer: z.string().min(1),
  distractors: z.array(z.string().min(1)),
});

const supportingSourceLocationsSchema = z.array(z.object({
  path: z.string(),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
}).nullable()).max(MAX_SUPPORTING_SOURCE_LOCATIONS).optional();

export const generatedFillSetSchema = z.object({
  questions: z.array(
    z.object({
      prompt: z.string().min(1),
      description: z.string().min(1),
      /** The PDF page (from 1) the question draws on; orders the set through the paper. */
      page: z.number().int().min(1).optional(),
      /** For a codebase: the file and lines the question draws on, in place of a page. */
      path: z.string().optional(),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
      supportingSourceLocations: supportingSourceLocationsSchema,
      blanks: z.array(generatedBlankSchema).min(1),
    }),
  ),
});

const rubricCriterionSchema = z.object({
  criterion: z.string().min(1),
  points: z.number().min(0).max(100),
  guidance: z.string().min(1),
});

export const modelWrittenRubricSchema = z.object({
  summary: z.string().min(1),
  criteria: z.array(rubricCriterionSchema).min(1),
});

export function validateModelRubricPoints(rubric: Pick<Rubric, "criteria">) {
  const total = rubric.criteria.reduce((sum, criterion) => sum + criterion.points, 0);
  if (Math.abs(total - 100) > 0.01) {
    throw new Error(`The rubric totals ${total} points instead of 100.`);
  }
}

export const generatedFreeResponseSetSchema = z.object({
  questions: z.array(
    z.object({
      prompt: z.string().min(1),
      description: z.string().min(1),
      /** The PDF page (from 1) the question draws on; orders the set through the paper. */
      page: z.number().int().min(1).optional(),
      /** For a codebase: the file and lines the question draws on, in place of a page. */
      path: z.string().optional(),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
      supportingSourceLocations: supportingSourceLocationsSchema,
      rubric: modelWrittenRubricSchema,
    }),
  ),
});

// The model supplies the correct answer plus distractors rather than an index into an
// option list, so a miscounted index can never mislabel the key.
export const generatedMultipleChoiceSetSchema = z.object({
  questions: z.array(
    z.object({
      prompt: z.string().min(1),
      description: z.string().min(1),
      /** The PDF page (from 1) the question draws on; orders the set through the paper. */
      page: z.number().int().min(1).optional(),
      /** For a codebase: the file and lines the question draws on, in place of a page. */
      path: z.string().optional(),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
      supportingSourceLocations: supportingSourceLocationsSchema,
      answer: z.string().min(1),
      distractors: z.array(z.string().min(1)).min(1),
      rationale: z.string().min(1),
    }),
  ),
});

/**
 * The grader's verdict on each free response: overall feedback plus one entry per rubric
 * criterion saying how many of its points were awarded, why (in particular, why partial marks),
 * and which passages of the response the decision rests on, quoted verbatim.
 */
export const freeResponseGradesSchema = z.object({
  grades: z.array(
    z.object({
      questionId: z.string().min(1),
      feedback: z.string().min(1),
      criteria: z
        .array(
          z.object({
            criterionIndex: z.number().int().min(0),
            pointsAwarded: z.number().min(0),
            justification: z.string().min(1),
            evidence: z.array(z.string()),
          }),
        )
        .min(1),
    }),
  ),
});

export type GeneratedFillSet = z.infer<typeof generatedFillSetSchema>;
export type GeneratedFreeResponseSet = z.infer<typeof generatedFreeResponseSetSchema>;

/** What the generator returns for a card with a fixed rubric. */
export const generatedFixedRubricSetSchema = z.object({
  questions: z.array(
    z.object({
      prompt: z.string().min(1),
      description: z.string().min(1),
      /** The PDF page (from 1) the question draws on; orders the set through the paper. */
      page: z.number().int().min(1).optional(),
      /** For a codebase: the file and lines the question draws on, in place of a page. */
      path: z.string().optional(),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
      supportingSourceLocations: supportingSourceLocationsSchema,
    }),
  ),
});
export type GeneratedFixedRubricSet = z.infer<typeof generatedFixedRubricSetSchema>;
export type GeneratedMultipleChoiceSet = z.infer<typeof generatedMultipleChoiceSetSchema>;
export type FreeResponseGrades = z.infer<typeof freeResponseGradesSchema>;

export type QuizChoice = { id: string; label: string };

export type QuestionSegment =
  | { type: "text"; value: string }
  | { type: "blank"; blankId: string };

export type StoredBlank = {
  id: string;
  answer: string;
  correctChoiceId: string;
};

export type StoredFillQuestion = {
  type: "fill_blank";
  id: string;
  blockId: string;
  warmup?: boolean;
  blockName?: string;
  description?: string;
  /** The PDF page the question draws on, when the generator reported one. */
  sourcePage?: number;
  /** For a codebase: the file and lines the question draws on, when the generator reported them. */
  sourceLocation?: SourceLocation;
  supportingSourceLocations?: (SourceLocation | null)[];
  segments: QuestionSegment[];
  choices: QuizChoice[];
  blanks: StoredBlank[];
};

export type Rubric = {
  summary: string;
  criteria: Array<{
    criterion: string;
    points: number;
    guidance: string;
    /** From a fixed rubric: the only points this criterion may award, one per level. */
    allowedPoints?: number[];
  }>;
  /**
   * From a fixed rubric. Sets saved before levels were editable carry no `allowedPoints`, and
   * award none, half, or all of a criterion's points.
   */
  fixed?: boolean;
  /** A fixed rubric's rule spanning its criteria. */
  gradingNote?: string;
  /** Illustrations of partial and full credit, shown once the attempt is graded. */
  sampleAnswers?: { partial: string; full: string };
};

export type FixedQuestionPrompt = { gradingSummary?: string };

export type StoredFreeResponseQuestion = {
  type: "free_response";
  id: string;
  blockId: string;
  warmup?: boolean;
  blockName?: string;
  description?: string;
  /** The PDF page the question draws on, when the generator reported one. */
  sourcePage?: number;
  /** For a codebase: the file and lines the question draws on, when the generator reported them. */
  sourceLocation?: SourceLocation;
  supportingSourceLocations?: (SourceLocation | null)[];
  prompt: string;
  fixedPrompt?: FixedQuestionPrompt;
  rubric: Rubric;
  rubricSettings?: QuestionRubricSettings;
};

export type QuestionRubricSettings = {
  mode: "manual" | "model";
  manual?: FixedRubric;
  model?: Rubric;
  instructions: string;
  manualNeedsReview?: boolean;
};

export type StoredMultipleChoiceQuestion = {
  type: "multiple_choice";
  id: string;
  blockId: string;
  warmup?: boolean;
  blockName?: string;
  description?: string;
  /** The PDF page the question draws on, when the generator reported one. */
  sourcePage?: number;
  /** For a codebase: the file and lines the question draws on, when the generator reported them. */
  sourceLocation?: SourceLocation;
  supportingSourceLocations?: (SourceLocation | null)[];
  prompt: string;
  /** Already shuffled at generation, so every attempt on this set sees the same order. */
  options: QuizChoice[];
  correctOptionId: string;
  /** Withheld until the review screen. */
  rationale: string;
};

export type StoredQuestion =
  | StoredFillQuestion
  | StoredFreeResponseQuestion
  | StoredMultipleChoiceQuestion;

// `warmup` is stripped from every public shape. Telling the participant an item does not
// count would undermine its use as a per-participant latency baseline (§3.2 F6); the review
// screen labels warm-ups after scoring instead.
export type PublicFillQuestion = Omit<StoredFillQuestion, "blanks" | "warmup" | "blockName" | "description" | "supportingSourceLocations"> & {
  blankIds: string[];
};

export type PublicFreeResponseQuestion = Omit<
  StoredFreeResponseQuestion,
  "rubric" | "rubricSettings" | "warmup" | "blockName" | "description" | "supportingSourceLocations"
>;
export type PublicMultipleChoiceQuestion = Omit<
  StoredMultipleChoiceQuestion,
  "correctOptionId" | "rationale" | "warmup" | "blockName" | "description" | "supportingSourceLocations"
>;
export type PublicQuestion =
  | PublicFillQuestion
  | PublicFreeResponseQuestion
  | PublicMultipleChoiceQuestion;

/**
 * What the landing page shown before a question set needs, and nothing more.
 *
 * Reading this does **not** serve a question, which is the whole point: the first question's
 * clock starts when the participant presses Start, not when the page loads. Deliberately free
 * of card names, item descriptions and warm-up flags — it is participant-facing.
 */
export type AttemptIntro = {
  administratorEmail?: string | null;
  attemptId: string;
  totalQuestions: number;
  /** Budget for the whole set in seconds, or null. Enforced once spent. */
  overallTimeLimitSeconds: number | null;
  /** True once a question has been served, meaning the clock is already running. */
  started: boolean;
  status: string;
};

export type AttemptView = {
  attemptId: string;
  questionSetId: string;
  paperName: string;
  /** Which viewer shows the source material beside the questions; absent means a PDF. */
  materialKind?: MaterialKind;
  /** The PDF's own title from its metadata, or null when it declares none worth showing. */
  paperTitle: string | null;
  // No model ID. The participant is not shown which model generated or grades their items, and
  // what is not displayed is not sent — `AttemptOutline` carries it for the researcher instead.
  currentIndex: number;
  totalQuestions: number;
  question: PublicQuestion;
  /** Persisted, participant-entered value for the question currently being shown. */
  draft: DraftAnswer;
  /** Participant-safe completion state in the attempt's fixed question order. */
  questionProgress: Array<{
    position: number;
    answered: boolean;
  }>;
  /** Budget for the whole set in seconds, or null when the set is unlimited. */
  overallTimeLimitSeconds: number | null;
  /**
   * Spent against that budget: every finished question's duration plus the live time on this one.
   * A sum rather than wall-clock, so a paused session or a closed laptop costs nothing.
   */
  overallElapsedMs: number;
  /** True once the server has stamped a first interaction, so a refresh does not re-ping. */
  firstInteractionRecorded: boolean;
};

/**
 * Researcher-facing plan of an attempt. Carries card names and generated descriptions,
 * so it must only ever back the summary screen, never the test-taking screens.
 */
export type AttemptOutlineItem = {
  position: number;
  questionId: string;
  type: StoredQuestion["type"];
  blockName: string;
  description: string;
  warmup: boolean;
  answered: boolean;
};

export type ExamineeFeedback = {
  commentsByQuestionId: Record<string, string>;
  submittedAt: string;
};

export type AttemptOutline = {
  imported?: boolean;
  disqualification?: string | null;
  generalFeedback?: string | null;
  attemptId: string;
  questionSetId: string;
  /** Username of the account that claimed this shared attempt, when applicable. */
  takerUsername: string | null;
  /** The set's name, falling back to the PDF filename when it was never named. */
  setLabel: string;
  paperName: string;
  /** The contribution statement the questions were scoped to; empty when none was given. */
  contributions: string;
  modelId: string;
  apiKeyPayer: ApiKeyPayer;
  materialUploader: MaterialUploader;
  status: string;
  /**
   * Whether this individual response may currently be opened by its assigned taker.
   */
  linkEnabled: boolean;
  totalQuestions: number;
  answeredCount: number;
  scoredQuestionCount: number;
  graded: boolean;
  /** Every question answered but no result stored yet, so grading can still be run. */
  gradable: boolean;
  /**
   * Origin to build the participant link from, from PUBLIC_BASE_URL. Empty falls back to
   * the browser's own origin — which would be wrong if the researcher is on localhost
   * while participants reach the app through a tunnel.
   */
  participantBaseUrl: string;
  examineeFeedback: ExamineeFeedback | null;
  items: AttemptOutlineItem[];
};

export const answerSubmissionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("fill_blank"),
    selections: z.record(z.string(), z.string().nullable()),
  }),
  z.object({
    type: z.literal("free_response"),
    response: z.string().trim().min(1).max(50_000),
  }),
  z.object({
    type: z.literal("multiple_choice"),
    optionId: z.string().min(1),
  }),
  // Declining the question. Carries no answer, and is accepted for any question type, so it
  // is exempt from the check that a submission's type matches the question being served.
  z.object({ type: z.literal("skip") }),
]);
export type AnswerSubmission = z.infer<typeof answerSubmissionSchema>;

/** Drafts are deliberately permissive: autosave must accept an editor mid-change. */
export const draftAnswerSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("fill_blank"),
    selections: z.record(z.string(), z.string().nullable()),
  }),
  z.object({
    type: z.literal("free_response"),
    response: z.string().max(50_000),
  }),
  z.object({
    type: z.literal("multiple_choice"),
    optionId: z.string().min(1).nullable(),
  }),
]);
export type DraftAnswer = z.infer<typeof draftAnswerSchema>;

export const draftSubmissionSchema = z.object({
  questionId: z.string().min(1),
  answer: draftAnswerSchema,
});

export function emptyDraft(question: PublicQuestion | StoredQuestion): DraftAnswer {
  if (question.type === "fill_blank") return { type: "fill_blank", selections: {} };
  if (question.type === "multiple_choice") {
    return { type: "multiple_choice", optionId: null };
  }
  return { type: "free_response", response: "" };
}

export function parseDraft(question: PublicQuestion | StoredQuestion, answerJson: string | null) {
  if (!answerJson) return emptyDraft(question);
  try {
    const raw = JSON.parse(answerJson) as Record<string, unknown>;
    // Attempts begun before draft autosave stored the same payload without a `type` field.
    const candidate =
      typeof raw.type === "string"
        ? raw
        : question.type === "fill_blank"
          ? { type: "fill_blank", selections: raw.selections ?? {} }
          : question.type === "multiple_choice"
            ? { type: "multiple_choice", optionId: raw.optionId ?? null }
            : { type: "free_response", response: raw.response ?? "" };
    const parsed = draftAnswerSchema.parse(candidate);
    return parsed.type === question.type ? parsed : emptyDraft(question);
  } catch {
    return emptyDraft(question);
  }
}

/** Whether a draft contains a response worth submitting or showing as answered. */
export function draftHasAnswer(draft: DraftAnswer) {
  if (draft.type === "fill_blank") return Object.values(draft.selections).some(Boolean);
  if (draft.type === "multiple_choice") return draft.optionId !== null;
  return draft.response.trim().length > 0;
}

/** Per-item timing telemetry carried into the graded result and the review screen. */
export type QuestionTiming = {
  durationMs: number | null;
  /** Time from the question first being served to the first answer interaction. */
  firstInteractionMs: number | null;
};

type ReviewBase = QuestionTiming & {
  /** Graded and shown, but excluded from the overall score. */
  warmup: boolean;
  /** Declined rather than answered. Scored 0, and labelled as skipped on the review. */
  skipped: boolean;
  /** Never answered because the overall budget ran out. Scored 0, and labelled separately. */
  timedOut: boolean;
};

export type FillReview = ReviewBase & {
  type: "fill_blank";
  questionId: string;
  segments: QuestionSegment[];
  score: number;
  blanks: Array<{
    blankId: string;
    selectedAnswer: string | null;
    correctAnswer: string;
    correct: boolean;
  }>;
};

/** How one rubric criterion was marked, with the response passages it was marked on. */
export type CriterionGrade = {
  criterion: string;
  points: number;
  awarded: number;
  justification: string;
  /** Character ranges of the response, as written, that this criterion's marks rest on. */
  spans: Array<{ start: number; end: number }>;
};

export type FreeResponseReview = ReviewBase & {
  type: "free_response";
  questionId: string;
  prompt: string;
  fixedPrompt?: FixedQuestionPrompt;
  response: string;
  rubric: Rubric;
  score: number;
  feedback: string;
  /** Per-criterion marks, one per rubric criterion. Absent for grades made before these existed
   * and for responses that were skipped or ran out of time. */
  criterionGrades?: CriterionGrade[];
};

export type MultipleChoiceReview = ReviewBase & {
  type: "multiple_choice";
  questionId: string;
  prompt: string;
  options: QuizChoice[];
  selectedOptionId: string | null;
  correctOptionId: string;
  correct: boolean;
  rationale: string;
  score: number;
};

export type QuestionReview = FillReview | FreeResponseReview | MultipleChoiceReview;

export type AssessmentResult = {
  attemptId: string;
  questionSetId: string;
  /** Current verified contact address for questions and submission deletion requests. */
  administratorEmail?: string | null;
  /** Username of the account that completed the attempt, when applicable. */
  takerUsername: string | null;
  paperName: string;
  /** Absent on results stored before codebases were supported, which were all from PDFs. */
  materialKind?: MaterialKind;
  /** The “what is being tested” statement stored with the question set. */
  contributions: string;
  /** Equal-weight average across scored questions only; warm-ups are excluded. */
  overallScore: number;
  scoredQuestionCount: number;
  warmupQuestionCount: number;
  questions: QuestionReview[];
};

export function shuffled<T>(values: T[]): T[] {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const randomIndex = Math.floor(Math.random() * (index + 1));
    [result[index], result[randomIndex]] = [result[randomIndex], result[index]];
  }
  return result;
}

/** Selects a random subset without replacement, leaving the candidate array untouched. */
export function sampleQuestions<T>(candidates: T[], count: number): T[] {
  if (!Number.isInteger(count) || count < 0 || count > candidates.length) {
    throw new Error("Cannot sample the requested number of questions from the candidate pool.");
  }
  return shuffled(candidates).slice(0, count);
}

export function parseSegments(prompt: string, blankIds: Set<string>): QuestionSegment[] {
  const segments: QuestionSegment[] = [];
  const pattern = /\{\{([^{}]+)\}\}/g;
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(prompt)) !== null) {
    if (match.index > cursor) {
      segments.push({ type: "text", value: prompt.slice(cursor, match.index) });
    }
    const blankId = match[1].trim();
    if (!blankIds.has(blankId)) {
      throw new Error(`Question references unknown blank "${blankId}".`);
    }
    segments.push({ type: "blank", blankId });
    cursor = match.index + match[0].length;
  }
  if (cursor < prompt.length) segments.push({ type: "text", value: prompt.slice(cursor) });

  for (const blankId of blankIds) {
    const occurrences = segments.filter(
      (segment) => segment.type === "blank" && segment.blankId === blankId,
    ).length;
    if (occurrences !== 1) {
      throw new Error(`Blank "${blankId}" must appear exactly once in its prompt.`);
    }
  }
  return segments;
}

export function prepareFillQuestions(
  generated: GeneratedFillSet,
  block: QuestionBlockConfig,
): StoredFillQuestion[] {
  return generated.questions.map((question) => {
    const ids = question.blanks.map((blank) => blank.id);
    if (new Set(ids).size !== ids.length) {
      throw new Error("A generated question contains duplicate blank IDs.");
    }
    const choices: QuizChoice[] = [];
    const blanks = question.blanks.map((blank) => {
      const answerChoice = { id: globalThis.crypto.randomUUID(), label: blank.answer.trim() };
      choices.push(answerChoice);
      for (const distractor of blank.distractors) {
        choices.push({ id: globalThis.crypto.randomUUID(), label: distractor.trim() });
      }
      return {
        id: blank.id,
        answer: blank.answer.trim(),
        correctChoiceId: answerChoice.id,
      };
    });
    return {
      type: "fill_blank" as const,
      id: globalThis.crypto.randomUUID(),
      blockId: block.id,
      warmup: block.warmup,
      blockName: block.name,
      description: question.description.trim(),
      sourcePage: question.page,
      sourceLocation: locationOf(question),
      supportingSourceLocations: question.supportingSourceLocations,
      segments: parseSegments(question.prompt, new Set(ids)),
      choices: shuffled(choices),
      blanks,
    };
  });
}

/** The generator's location fields as one value, or nothing when it reported no file. */
function locationOf(question: {
  path?: string;
  startLine?: number;
  endLine?: number;
}): SourceLocation | undefined {
  if (!question.path) return undefined;
  const startLine = question.startLine ?? 1;
  return { path: question.path, startLine, endLine: Math.max(startLine, question.endLine ?? startLine) };
}

/** Code locations in file-tree order: by path, then by first line. */
function compareLocations(a?: SourceLocation, b?: SourceLocation): number {
  if (!a || !b) return a ? -1 : b ? 1 : 0;
  return (
    a.path.localeCompare(b.path, "en", { sensitivity: "base", numeric: true }) ||
    a.startLine - b.startLine
  );
}

const QUESTION_TYPE_ORDER = {
  multiple_choice: 0,
  fill_blank: 1,
  free_response: 2,
} as const;

/**
 * Attempt order: question type first (multiple choice, fill in the blank, free
 * response), then the PDF page each item draws on, or for a codebase its file and
 * line. The sort is stable, so items of the same type on the same page keep their
 * generated order, and a question with no reported place sits after the placed
 * ones of that type.
 */
export function orderQuestions<
  T extends { type?: string; sourcePage?: number; sourceLocation?: SourceLocation },
>(
  questions: T[],
): T[] {
  return questions
    .map((question, index) => ({ question, index }))
    .sort((a, b) => {
      const typeA =
        QUESTION_TYPE_ORDER[a.question.type as keyof typeof QUESTION_TYPE_ORDER] ??
        Number.POSITIVE_INFINITY;
      const typeB =
        QUESTION_TYPE_ORDER[b.question.type as keyof typeof QUESTION_TYPE_ORDER] ??
        Number.POSITIVE_INFINITY;
      return (
        typeA - typeB ||
        (a.question.sourcePage ?? Number.POSITIVE_INFINITY) -
          (b.question.sourcePage ?? Number.POSITIVE_INFINITY) ||
        compareLocations(a.question.sourceLocation, b.question.sourceLocation) ||
        a.index - b.index
      );
    })
    .map(({ question }) => question);
}

export function prepareFreeResponseQuestions(
  generated: GeneratedFreeResponseSet,
  block: QuestionBlockConfig,
): StoredFreeResponseQuestion[] {
  return generated.questions.map((question) => ({
    type: "free_response",
    id: globalThis.crypto.randomUUID(),
    blockId: block.id,
    warmup: block.warmup,
    blockName: block.name,
    description: question.description.trim(),
    sourcePage: question.page,
    sourceLocation: locationOf(question),
    supportingSourceLocations: question.supportingSourceLocations,
    prompt: block.type === "fixed_free_response" ? block.prompt : question.prompt.trim(),
    ...(block.type === "fixed_free_response" ? { fixedPrompt: {} } : {}),
    rubric: question.rubric,
  }));
}

/** Points a criterion of a set saved before levels were editable may award: none, half, all. */
export function fixedLevelPoints(points: number): [number, number, number] {
  return [0, points / 2, points];
}

/** A fixed criterion's description and levels as one block of guidance. */
export function fixedCriterionGuidance(
  rubric: FixedRubric,
  criterion: FixedRubric["criteria"][number],
): string {
  const points = levelPoints(rubric, criterion.points);
  return [
    criterion.description,
    ...rubric.levels.map((level, index) => {
      const pointLabel = `${points[index]} points`;
      const heading = level.label.trim() ? `${level.label} (${pointLabel})` : pointLabel;
      const description = criterion.descriptions[index]?.trim();
      return description ? `${heading}: ${description}` : heading;
    }),
  ]
    .filter(Boolean)
    .join("\n");
}

/** Older fixed rubrics had a generated guidance suffix and a pair of sample answers. */
export function withoutGeneratedFixedRubricAdditions(rubric: Rubric): Rubric {
  if (!rubric.fixed || !rubric.sampleAnswers) return rubric;
  const { sampleAnswers: _sampleAnswers, ...fixedRubric } = rubric;
  return {
    ...fixedRubric,
    criteria: rubric.criteria.map((criterion) => {
      const noteAt = criterion.guidance.lastIndexOf("\nFor this question: ");
      return noteAt < 0 ? criterion : { ...criterion, guidance: criterion.guidance.slice(0, noteAt) };
    }),
  };
}

/** Joins a fixed-rubric question to its rubric summary; displays split on it to set the summary apart. */
export const GRADING_SUMMARY_SEPARATOR = "\n\nHow your answer is graded: ";

export function compileFixedRubric(rubric: FixedRubric): Rubric {
  return {
    summary: rubric.summary.trim() ? rubric.summary : "",
    criteria: rubric.criteria.map((criterion) => ({
      criterion: criterion.criterion,
      points: criterion.points,
      guidance: fixedCriterionGuidance(rubric, criterion),
      allowedPoints: [...new Set(levelPoints(rubric, criterion.points))].sort((x, y) => x - y),
    })),
    fixed: true,
    ...(rubric.gradingNote.trim() ? { gradingNote: rubric.gradingNote.trim() } : {}),
  };
}

/**
 * Questions from a fixed-rubric card carry its summary when supplied and its fixed criteria.
 */
export function prepareFixedRubricQuestions(
  generated: GeneratedFixedRubricSet,
  block: QuestionBlockConfig,
  rubric: FixedRubric,
): StoredFreeResponseQuestion[] {
  const summary = rubric.summary.trim() ? rubric.summary : "";
  return generated.questions.map((question) => ({
    type: "free_response",
    id: globalThis.crypto.randomUUID(),
    blockId: block.id,
    warmup: block.warmup,
    blockName: block.name,
    description: question.description.trim(),
    sourcePage: question.page,
    sourceLocation: locationOf(question),
    supportingSourceLocations: question.supportingSourceLocations,
    ...(block.type === "fixed_free_response"
      ? { prompt: block.prompt, fixedPrompt: summary ? { gradingSummary: summary } : {} }
      : { prompt: question.prompt.trim() + (summary ? GRADING_SUMMARY_SEPARATOR + summary : "") }),
    rubric: compileFixedRubric(rubric),
    rubricSettings: {
      mode: "manual",
      manual: rubric,
      instructions: block.type === "free_response" || block.type === "fixed_free_response" ? block.rubricPrompt : "",
    },
  }));
}

/** Compares option text the same way fill-in-the-blank grading compares answers. */
function sameOptionText(a: string, b: string) {
  return (
    a.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US") ===
    b.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US")
  );
}

export function prepareMultipleChoiceQuestions(
  generated: GeneratedMultipleChoiceSet,
  block: QuestionBlockConfig,
): StoredMultipleChoiceQuestion[] {
  return generated.questions.map((question) => {
    const answer = question.answer.trim();
    const distractors = question.distractors.map((distractor) => distractor.trim());

    // A distractor equal to the key leaves the item with two correct options, so reject
    // the whole generation rather than storing an unanswerable question.
    if (distractors.some((distractor) => sameOptionText(distractor, answer))) {
      throw new Error("A generated question repeats its correct answer as a distractor.");
    }
    for (let index = 1; index < distractors.length; index += 1) {
      if (
        distractors
          .slice(0, index)
          .some((earlier) => sameOptionText(earlier, distractors[index]))
      ) {
        throw new Error("A generated question contains duplicate options.");
      }
    }

    const correctOption = { id: globalThis.crypto.randomUUID(), label: answer };
    const options = shuffled([
      correctOption,
      ...distractors.map((label) => ({ id: globalThis.crypto.randomUUID(), label })),
    ]);
    return {
      type: "multiple_choice" as const,
      id: globalThis.crypto.randomUUID(),
      blockId: block.id,
      warmup: block.warmup,
      blockName: block.name,
      description: question.description.trim(),
      sourcePage: question.page,
      sourceLocation: locationOf(question),
      supportingSourceLocations: question.supportingSourceLocations,
      prompt: question.prompt.trim(),
      options,
      correctOptionId: correctOption.id,
      rationale: question.rationale.trim(),
    };
  });
}

/** Researcher-facing card label, blank for questions generated before names existed. */
export function questionBlockName(question: StoredQuestion): string {
  return question.blockName?.trim() ?? "";
}

/** Normalizes the flag for question sets stored before warm-ups existed. */
export function isWarmup(question: StoredQuestion): boolean {
  return question.warmup === true;
}

export function toPublicQuestion(question: StoredQuestion): PublicQuestion {
  if (question.type === "free_response") {
    const { rubric: _r, rubricSettings: _settings, warmup: _w, blockName: _b, description: _d, supportingSourceLocations: _sources, ...publicQuestion } =
      question;
    return publicQuestion;
  }
  if (question.type === "multiple_choice") {
    const {
      correctOptionId: _correctOptionId,
      rationale: _rationale,
      warmup: _warmup,
      blockName: _blockName,
      description: _description,
      supportingSourceLocations: _sources,
      ...publicQuestion
    } = question;
    return publicQuestion;
  }
  const { blanks, warmup: _w, blockName: _b, description: _d, supportingSourceLocations: _sources, ...publicQuestion } =
    question;
  return {
    ...publicQuestion,
    blankIds: blanks.map((blank) => blank.id),
  };
}
