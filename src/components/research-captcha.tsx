"use client";

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";

import {
  createDefaultStudyBlocks,
  createDefaultStudyTemplate,
  DEFAULT_GRADING_INSTRUCTIONS,
  isLegacyStarterTemplate,
} from "@/lib/default-study-template";
import {
  batchTestNames,
  readBatchManuscripts,
  type BatchManuscript,
} from "@/lib/batch-manuscripts";
import { errorFromPayload, isOpenRouterError } from "@/lib/openrouter-errors";
import { downloadQuestionPdfs } from "@/lib/download-question-pdfs";
import { MAX_PDF_BYTES, MAX_ZIP_BYTES, pdfTooLargeMessage, zipTooLargeMessage } from "@/lib/uploads";
import {
  completeOpenRouterOAuth,
  readBrowserOpenRouterKey,
  validateBrowserOpenRouterKey,
  type KeySource,
} from "@/lib/openrouter-browser-key";

import { FixedRubricEditor, starterFixedRubric } from "@/components/fixed-rubric-editor";
import { AttemptJsonExport, AttemptPdfExport } from "@/components/attempt-transfer";
import { CodebaseField } from "@/components/codebase-field";
import {
  createDefaultCodeBlocks,
  DEFAULT_CODE_GRADING_INSTRUCTIONS,
} from "@/lib/default-code-template";
import { FieldHint } from "@/components/field-hint";
import { ManuscriptField } from "@/components/manuscript-field";
import { ProfessorOpenRouterPanel } from "@/components/professor-openrouter-panel";
import { ToastStack, type ToastItem } from "@/components/toast-stack";
import { SetOverview } from "@/components/set-overview";
import { TemplateTransfer } from "@/components/template-transfer";
import { MaterialTag } from "@/components/material-tag";
import { WorkflowTag } from "@/components/workflow-tag";
import {
  CreatedTestAllowlistEditor,
  TakerAllowlistField,
} from "@/components/taker-allowlist-field";
import {
  loadAttemptEntry,
  serveAttempt,
  type AttemptEntry,
} from "@/components/quiz/attempt-entry";
import { AttemptIntroPage } from "@/components/quiz/attempt-intro";
import { AttemptSummary } from "@/components/quiz/attempt-summary";
import { QuizWorkspace, ResultView } from "@/components/quiz/quiz-workspace";
import {
  DEFAULT_FILL_PROMPT,
  DEFAULT_FREE_RESPONSE_PROMPT,
  DEFAULT_FREE_RESPONSE_RUBRIC_PROMPT,
  DEFAULT_MULTIPLE_CHOICE_PROMPT,
  activeFixedRubric,
  fixedRubricProblems,
  isFreeResponseBlock,
  isInvitationTemplate,
  endpointOf,
  materialKindOf,
  questionBlockSchema,
  type AssessmentResult,
  type AttemptIntro,
  type AttemptListEntry,
  type AttemptOutline,
  type AttemptView,
  type ApiKeyPayer,
  type CreatedTestEntry,
  type MaterialKind,
  type MaterialUploader,
  type QuestionSetOverview,
  type PdfEngine,
  type QuestionBlockConfig,
  type StudyTemplateConfig,
  type StudyTemplateSummary,
} from "@/lib/quiz";
import { useModelEndpoints } from "@/lib/use-model-endpoints";
import { userFacingMessage } from "@/lib/user-facing-error";
import { workflowFor } from "@/lib/workflows";

type CatalogModel = {
  id: string;
  name: string;
  contextLength?: number;
  inputModalities: string[];
  recommended: boolean;
};

const DEFAULT_MODEL_ID = "openai/gpt-6-sol";
/**
 * Copies text to the clipboard, reporting rather than throwing when the browser refuses.
 *
 * Browsers allow clipboard writes only shortly after a click or key press. A link that becomes
 * available once a long generation job finishes arrives well after that, so the write is refused
 * ("Clipboard write was blocked due to lack of user activation") even though nothing went wrong;
 * the caller then offers a Copy button, whose own click permits the write.
 */
async function tryCopyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** The "Assessment created" notice: the new test's link, and whether it reached the clipboard. */
type CreatedNotice = { link: string; copied: boolean; copyBlocked?: boolean };
/** The outcome of a batch: one entry per manuscript, created or not. */
type BatchNotice = {
  created: { name: string; link: string }[];
  failed: { name: string; message: string }[];
  copied?: boolean;
};

const MANUSCRIPT_FIELDS = new Set(["paper", "paperUrl", "paperUrls", "codebase", "repoUrl", "repoToken"]);

/** JSON with object keys sorted, so two equal values serialize the same whatever their key order. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  );
}

/**
 * Whether two card lists are the same configuration. Both are normalized first: a draft restored
 * from the server has been through the schema, which fills in defaults and reorders keys.
 */
function sameBlocks(a: QuestionBlockConfig[], b: QuestionBlockConfig[]): boolean {
  const normalize = (blocks: QuestionBlockConfig[]) =>
    canonicalJson(blocks.map((block) => questionBlockSchema.parse(block)));
  try {
    return normalize(a) === normalize(b);
  } catch {
    return false;
  }
}

/** The standard question families and grading instructions for each kind of source material. */
function standardDefaults(kind: MaterialKind) {
  return kind === "code"
    ? { blocks: createDefaultCodeBlocks(), gradingInstructions: DEFAULT_CODE_GRADING_INSTRUCTIONS }
    : { blocks: createDefaultStudyBlocks(), gradingInstructions: DEFAULT_GRADING_INSTRUCTIONS };
}

/**
 * Why the form's uploaded material is too big to send, or "" when it fits. Checked before the
 * upload starts: the server can only refuse an oversized file once it has arrived, and over a
 * tunnel that is minutes of waiting for a no.
 */
function oversizedMaterial(form: FormData): string {
  const paper = form.get("paper");
  if (paper instanceof File && paper.size > MAX_PDF_BYTES) return pdfTooLargeMessage(paper.size);
  const codebase = form.get("codebase");
  if (codebase instanceof File && codebase.size > MAX_ZIP_BYTES) {
    return zipTooLargeMessage(codebase.size);
  }
  return "";
}

/** A copy of the form carrying one batch manuscript in place of the whole batch. */
type CatalogSort = "newest" | "oldest" | "name-asc" | "name-desc" | "attempts" | "score";

/** The sort choices each list offers; the first is its default. */
const CATALOG_SORTS: Record<"resume" | "mine", Array<{ value: CatalogSort; label: string }>> = {
  resume: [
    { value: "newest", label: "Newest first" },
    { value: "oldest", label: "Oldest first" },
    { value: "name-asc", label: "Name, A–Z" },
    { value: "name-desc", label: "Name, Z–A" },
    { value: "attempts", label: "Most attempts" },
  ],
  mine: [
    { value: "newest", label: "Newest first" },
    { value: "oldest", label: "Oldest first" },
    { value: "name-asc", label: "Name, A–Z" },
    { value: "name-desc", label: "Name, Z–A" },
    { value: "score", label: "Highest score" },
  ],
};

const compareNames = (a: string, b: string) =>
  a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });

/**
 * A copy of the list in the chosen order. Ties, and choices that do not apply to the list, fall
 * back to newest first, so the order never depends on how the server happened to return rows.
 */
function sortCatalog<T>(
  rows: T[],
  sort: CatalogSort,
  fields: { name: (row: T) => string; date: (row: T) => string; attempts?: (row: T) => number; score?: (row: T) => number | null },
): T[] {
  const newest = (a: T, b: T) => fields.date(b).localeCompare(fields.date(a));
  const order: Record<CatalogSort, (a: T, b: T) => number> = {
    newest,
    oldest: (a, b) => -newest(a, b),
    "name-asc": (a, b) => compareNames(fields.name(a), fields.name(b)) || newest(a, b),
    "name-desc": (a, b) => compareNames(fields.name(b), fields.name(a)) || newest(a, b),
    attempts: (a, b) => (fields.attempts ? fields.attempts(b) - fields.attempts(a) : 0) || newest(a, b),
    // Ungraded rows have no score and go last.
    score: (a, b) =>
      (fields.score ? (fields.score(b) ?? -1) - (fields.score(a) ?? -1) : 0) || newest(a, b),
  };
  return [...rows].sort(order[sort]);
}

/** The words a search for a test's source material matches. */
function materialKindLabel(kind: MaterialKind): string {
  return kind === "code" ? "codebase code" : "manuscript pdf paper";
}

function formForManuscript(form: FormData, item: BatchManuscript): FormData {
  const copy = new FormData();
  for (const [key, value] of form.entries()) {
    if (!MANUSCRIPT_FIELDS.has(key)) copy.append(key, value);
  }
  if (item.kind === "file") copy.set("paper", item.file, item.file.name);
  else if (item.kind === "link") copy.set("paperUrl", item.url);
  else if (item.kind === "zip") copy.set("codebase", item.file, item.file.name);
  else {
    copy.set("repoUrl", item.url);
    // One token for the whole batch, e.g. a course organisation's, sent with every repository.
    const token = form.get("repoToken");
    if (typeof token === "string" && token.trim()) copy.set("repoToken", token);
  }
  return copy;
}
const FEATURED_MODEL_IDS = [
  "anthropic/claude-opus-5.5",
  DEFAULT_MODEL_ID,
  "openai/gpt-6-luna",
] as const;
const FEATURED_MODELS: CatalogModel[] = [
  {
    id: "anthropic/claude-opus-5.5",
    name: "Claude Opus 5.5",
    inputModalities: ["text", "file"],
    recommended: true,
  },
  {
    id: DEFAULT_MODEL_ID,
    name: "GPT-6 Sol",
    inputModalities: ["text", "file"],
    recommended: true,
  },
  {
    id: "openai/gpt-6-luna",
    name: "GPT-6 Luna",
    inputModalities: ["text", "file"],
    recommended: true,
  },
];

function withFeaturedModels(catalog: CatalogModel[]) {
  const featuredIds = new Set(FEATURED_MODELS.map((model) => model.id));
  return [...FEATURED_MODELS, ...catalog.filter((model) => !featuredIds.has(model.id))];
}

function preferredModel(catalog: CatalogModel[]) {
  return (
    catalog.find((model) => model.id === DEFAULT_MODEL_ID) ??
    catalog.find((model) => /anthropic\/claude.*sonnet/i.test(model.id)) ??
    catalog.find((model) => model.recommended) ??
    catalog[0] ??
    null
  );
}

/**
 * The model list for an endpoint, before any key is pasted. OpenRouter's is public and gets the
 * featured models in front; an institution's is read with the creator's stored key for it and
 * holds only the gateway's own names, so nothing is added to it.
 */
async function fetchCatalog(endpoint: string): Promise<CatalogModel[]> {
  const openRouter = endpoint === "openrouter";
  try {
    const response = await fetch(`/api/openrouter/models?endpoint=${encodeURIComponent(endpoint)}`, {
      cache: "no-store",
    });
    const payload = (await response.json()) as { models?: CatalogModel[]; error?: string };
    if (!response.ok) throw new Error(payload.error ?? "Unable to load models.");
    return openRouter ? withFeaturedModels(payload.models ?? []) : (payload.models ?? []);
  } catch {
    return openRouter ? FEATURED_MODELS : [];
  }
}

function ModelPicker({
  models,
  selected,
  search,
  open,
  loading,
  onSearchChange,
  onOpenChange,
  onSelect,
  providerName,
}: {
  models: CatalogModel[];
  selected: CatalogModel | null;
  search: string;
  open: boolean;
  loading: boolean;
  /** Whose catalog this is, for the labels: "OpenRouter" or the institution's name. */
  providerName: string;
  onSearchChange: (value: string) => void;
  onOpenChange: (open: boolean) => void;
  onSelect: (model: CatalogModel) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const query = search === selected?.name ? "" : search.trim().toLowerCase();
  const featured = FEATURED_MODEL_IDS.flatMap((id) => {
    const model = models.find((candidate) => candidate.id === id);
    return model ? [model] : [];
  });
  // An institution's gateway names its models itself, so none of the featured ones may be there;
  // then the whole list is the starting view.
  const visibleModels = query
    ? models.filter(
        (model) =>
          model.name.toLowerCase().includes(query) ||
          model.id.toLowerCase().includes(query),
      )
    : showAll || featured.length === 0
      ? models
      : featured;

  return (
    <div className="model-picker">
      <input
        ref={inputRef}
        className="search-control model-search-control"
        aria-label={`Search ${providerName} models`}
        value={search}
        onChange={(event) => {
          onSearchChange(event.target.value);
          onOpenChange(true);
        }}
        onFocus={() => onOpenChange(true)}
        onBlur={() => window.setTimeout(() => onOpenChange(false), 150)}
        placeholder={loading ? "Loading models..." : "Search or choose a model"}
        disabled={loading}
      />
      <button
        className="model-search-button"
        type="button"
        aria-label={`Clear selection and search all ${providerName} models`}
        title="Search all models"
        disabled={loading}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          onSearchChange("");
          setShowAll(true);
          onOpenChange(true);
          inputRef.current?.focus();
        }}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="11" cy="11" r="6.5" />
          <path d="m16 16 4 4" />
        </svg>
      </button>
      {open && !loading && (
        <ul className="model-results">
          {visibleModels.map((model) => (
            <li key={model.id}>
              <button
                className="model-option"
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onSelect(model);
                  onOpenChange(false);
                }}
              >
                <strong>
                  {model.name}{" "}
                  {model.recommended && <span className="pill">Recommended</span>}
                </strong>
                <span>{model.id}</span>
              </button>
            </li>
          ))}
          {visibleModels.length === 0 && (
            <li className="model-results-empty">
              {query
                ? "No models match that search."
                : `No ${providerName} models yet. Save your ${providerName} API key under API Access.`}
            </li>
          )}
          {!query && !showAll && models.length > visibleModels.length && (
            <li className="model-results-more">
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setShowAll(true)}
              >
                See more
                <span>Browse the entire {providerName} catalog</span>
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

const BLOCK_LABELS: Record<QuestionBlockConfig["type"], string> = {
  fill_blank: "Fill in the blank",
  multiple_choice: "Multiple choice",
  free_response: "Free response",
  fixed_free_response: "Fixed free-response",
};

function newBlock(type: QuestionBlockConfig["type"]): QuestionBlockConfig {
  const id = crypto.randomUUID();
  if (type === "fill_blank") {
    return {
      id,
      type,
      name: "",
      count: 5,
      candidatePoolSize: 15,
      distractorsPerBlank: 3,
      warmup: false,
      prompt: DEFAULT_FILL_PROMPT,
    };
  }
  if (type === "multiple_choice") {
    return {
      id,
      type,
      name: "",
      count: 5,
      candidatePoolSize: 15,
      optionsPerQuestion: 4,
      warmup: false,
      prompt: DEFAULT_MULTIPLE_CHOICE_PROMPT,
    };
  }
  if (type === "fixed_free_response") {
    return {
      id,
      type,
      name: "",
      count: 1,
      candidatePoolSize: 1,
      warmup: false,
      prompt: "",
      rubricPrompt: DEFAULT_FREE_RESPONSE_RUBRIC_PROMPT,
    };
  }
  return {
    id,
    type,
    name: "",
    count: 2,
    candidatePoolSize: 6,
    warmup: false,
    prompt: DEFAULT_FREE_RESPONSE_PROMPT,
    rubricPrompt: DEFAULT_FREE_RESPONSE_RUBRIC_PROMPT,
  };
}

export function ResearchCaptcha({
  username,
  initialGetStartedHidden = false,
  initialMode = "default",
  canAdministerTests,
  mfaEnrolled,
}: {
  username: string;
  canAdministerTests: boolean;
  mfaEnrolled: boolean;
  /** The account's saved choice to hide the Get started guide, read on the server. */
  initialGetStartedHidden?: boolean;
  initialMode?: "default" | "mine";
}) {
  const [getStartedHidden, setGetStartedHidden] = useState(initialGetStartedHidden);

  /**
   * Shows or hides the guide at once and saves the choice to the account, so it holds in every
   * browser and later session. A failed save leaves the page as chosen; it is a display preference,
   * and the next visit simply shows the last saved state.
   */
  function changeGetStartedHidden(hidden: boolean) {
    setGetStartedHidden(hidden);
    void fetch("/api/preferences", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ getStartedHidden: hidden }),
    }).catch(() => undefined);
  }

  const [mode, setMode] = useState<"default" | "custom" | "resume" | "mine">(
    initialMode,
  );
  const endpoints = useModelEndpoints();
  /** Where this test's model requests go: "openrouter" or the user's institution group. */
  const [endpoint, setEndpoint] = useState("openrouter");
  const institution = endpoint !== "openrouter";
  const endpointLabel = endpoints?.find((entry) => entry.id === endpoint)?.label ?? "OpenRouter";
  /** The endpoint whose catalog `models` holds, so a switch knows to load the other one. */
  const catalogEndpoint = useRef("openrouter");
  /** A model chosen in a configuration whose endpoint's catalog has not loaded yet. */
  const pendingModelId = useRef<string | null>(null);
  /** Set when the restored setup named no endpoint, so a grouped user starts on their institution. */
  const endpointDefaultPending = useRef(false);
  const [models, setModels] = useState<CatalogModel[]>(FEATURED_MODELS);
  const [selectedModel, setSelectedModel] = useState<CatalogModel | null>(null);
  const [modelSearch, setModelSearch] = useState("");
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [pdfEngine, setPdfEngine] = useState<PdfEngine>("native");
  /** Whether questions come from a manuscript PDF or a codebase. */
  const [materialKind, setMaterialKind] = useState<MaterialKind>("pdf");
  const [blocks, setBlocks] = useState<QuestionBlockConfig[]>(createDefaultStudyBlocks);
  /** In-progress count text so clearing a card's question count does not snap to 0. */
  const [countDrafts, setCountDrafts] = useState<Record<string, string>>({});
  /** In-progress pool text so the absolute candidate count can also be cleared and retyped. */
  const [poolSizeDrafts, setPoolSizeDrafts] = useState<Record<string, string>>({});
  /** Whole minutes in the form, seconds in the data. Empty means no overall limit. */
  const [overallLimitMinutes, setOverallLimitMinutes] = useState("30");
  const [requireSeb, setRequireSeb] = useState(false);
  const [gradingInstructions, setGradingInstructions] = useState(DEFAULT_GRADING_INSTRUCTIONS);
  const [loadingModels, setLoadingModels] = useState(false);
  const [working, setWorking] = useState(false);
  const [generationStatus, setGenerationStatus] = useState("");
  const [generationNotice, setGenerationNotice] = useState<CreatedNotice | null>(null);
  // Batch mode of the manuscript field: one test per manuscript, on the creator-uploads workflows.
  const [batchManuscripts, setBatchManuscripts] = useState(false);
  const [batchNotice, setBatchNotice] = useState<BatchNotice | null>(null);
  const [error, setError] = useState("");
  const [failedGenerationJobId, setFailedGenerationJobId] = useState("");
  // Which subtab of *New question set* was last open, so returning to the tab restores it.
  const [newSetView, setNewSetView] = useState<"default" | "custom">("default");
  // Question family cards on the Advanced subtab that are folded down to their header.
  const [collapsedBlocks, setCollapsedBlocks] = useState<ReadonlySet<string>>(() => new Set());
  const [sharingSetId, setSharingSetId] = useState("");
  const [copiedSetId, setCopiedSetId] = useState("");
  const [shareError, setShareError] = useState("");
  const [attempt, setAttempt] = useState<AttemptView | null>(null);
  /** Landing page for a question set that has not been served yet. */
  const [intro, setIntro] = useState<AttemptIntro | null>(null);
  const [outline, setOutline] = useState<AttemptOutline | null>(null);
  const [result, setResult] = useState<AssessmentResult | null>(null);
  const [setName, setSetName] = useState("");
  const [takerAllowlistText, setTakerAllowlistText] = useState("");
  const [createdTests, setCreatedTests] = useState<CreatedTestEntry[]>([]);
  // Tests ticked in Tests You've Created for CSV and PDF downloads.
  const [selectedTestIds, setSelectedTestIds] = useState<ReadonlySet<string>>(() => new Set());
  const [preparingPdfs, setPreparingPdfs] = useState(false);
  // A deleted test leaves the selection, so "Print selected" never counts a test that is gone.
  useEffect(() => {
    setSelectedTestIds((current) => {
      const present = new Set(createdTests.map((test) => test.id));
      const kept = [...current].filter((id) => present.has(id));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [createdTests]);
  const [attemptList, setAttemptList] = useState<AttemptListEntry[]>([]);
  const [myAssessments, setMyAssessments] = useState<AttemptListEntry[]>([]);
  const [catalogSearch, setCatalogSearch] = useState("");
  const [catalogSort, setCatalogSort] = useState<CatalogSort>("newest");
  /** Attempt whose link is mid-update, so only that row's button shows a pending state. */
  const [togglingLinkId, setTogglingLinkId] = useState("");
  const [resettingId, setResettingId] = useState("");
  const [expandedTestIds, setExpandedTestIds] = useState<Set<string>>(new Set());
  const [allowlistOpenTestIds, setAllowlistOpenTestIds] = useState<Set<string>>(new Set());
  const [paperError, setPaperError] = useState("");
  // Key problems found while generating or grading (a rejected or expired key), shown as a
  // notification like every other page-wide message.
  const [keyError, setKeyError] = useState("");
  /** The API Access panel's own messages: failed saves and loads, and confirmed key changes. */
  const [panelNotices, setPanelNotices] = useState<
    Array<{ id: number; tone: "success" | "error"; message: string }>
  >([]);
  const nextPanelNoticeId = useRef(0);
  const notifyFromPanel = useCallback((tone: "success" | "error", message: string) => {
    nextPanelNoticeId.current += 1;
    const id = nextPanelNoticeId.current;
    setPanelNotices((current) => [...current, { id, tone, message }]);
  }, []);
  // A newly saved or connected key answers the last complaint about the old one.
  useEffect(() => {
    const clear = () => setKeyError("");
    window.addEventListener("grecaptcha:openrouter-credential-changed", clear);
    return () => window.removeEventListener("grecaptcha:openrouter-credential-changed", clear);
  }, []);
  /** The set whose overview is open. Replaces the old inline rename in the list. */
  const [setOverview, setSetOverview] = useState<QuestionSetOverview | null>(null);
  /**
   * Browser-history mirror of the screens stacked on top of the dashboard.
   *
   * Every screen here is React state on one route, so without this the browser's Back button
   * leaves the app entirely — from anywhere in the dashboard it went to `/login`, which reads as
   * being signed out. One history entry is pushed per layer and popped back off in step, so Back
   * walks the screens the way it walks pages.
   *
   * A ref rather than state: it is read inside async handlers and inside the popstate listener,
   * where a captured state value would be stale.
   */
  const layers = useRef<Array<"overview" | "outline" | "assessment">>([]);
  const [templates, setTemplates] = useState<StudyTemplateSummary[]>([]);
  const [templateId, setTemplateId] = useState("");
  // Invitations share the templates table but are tests, managed under Tests You've Created; the
  // template card only offers saved question configurations.
  const questionTemplates = templates.filter((template) => !isInvitationTemplate(template));
  const [templateName, setTemplateName] = useState("");
  const [apiKeyPayer, setApiKeyPayer] = useState<ApiKeyPayer>("creator");
  const [materialUploader, setMaterialUploader] =
    useState<MaterialUploader>("creator");
  const [templateStatus, setTemplateStatus] = useState("");
  // Blocks autosaving until the stored draft has been applied, so the restore is never
  // overwritten by the component's own initial state.
  const [restored, setRestored] = useState(false);

  const currentConfig = useMemo<StudyTemplateConfig>(
    () => ({
      modelId: selectedModel?.id ?? "",
      endpoint,
      pdfEngine,
      materialKind,
      blocks,
      randomize: false,
      overallTimeLimitSeconds: overallLimitMinutes
        ? Number(overallLimitMinutes) * 60
        : null,
      gradingInstructions,
      requireSeb,
    }),
    [selectedModel, endpoint, pdfEngine, materialKind, blocks, overallLimitMinutes, gradingInstructions, requireSeb, apiKeyPayer, materialUploader],
  );
  // Batch applies only where the test creator supplies the manuscripts, and only to PDFs so far.
  const isBatch = batchManuscripts && materialUploader === "creator";

  /**
   * Switches between a manuscript and a codebase. Question families and grading instructions still
   * at the standard defaults for the old kind are swapped for the new kind's, since a manuscript's
   * families make no sense for code; anything the creator has edited is kept as it is.
   */
  function chooseMaterialKind(next: MaterialKind) {
    setPaperError("");
    if (next === materialKind) return;
    const from = standardDefaults(materialKind);
    const to = standardDefaults(next);
    const blocksUntouched = sameBlocks(blocks, from.blocks);
    if (blocksUntouched) {
      setBlocks(to.blocks);
      setCountDrafts({});
      setPoolSizeDrafts({});
    }
    if (gradingInstructions === from.gradingInstructions) {
      setGradingInstructions(to.gradingInstructions);
    }
    setMaterialKind(next);
    setTemplateStatus(
      blocksUntouched
        ? `Loaded the standard question families for ${next === "code" ? "a codebase" : "a manuscript"}.`
        : `Kept your edited question families. They were set up before you chose ${
            next === "code" ? "a codebase" : "a manuscript"
          }, so check that their prompts fit it.`,
    );
  }
  /**
   * Switches where model requests go. The model list reloads for the new endpoint (its model names
   * are its own), and API Access shows that endpoint's stored key. Takers never pay on an
   * institution endpoint, so choosing one makes the creator the payer.
   */
  function chooseEndpoint(next: string) {
    endpointDefaultPending.current = false;
    if (next === endpoint) return;
    setKeyError("");
    setEndpoint(next);
    const label = endpoints?.find((entry) => entry.id === next)?.label ?? "OpenRouter";
    if (next !== "openrouter" && apiKeyPayer === "taker") {
      setApiKeyPayer("creator");
      setTemplateStatus(
        `Switched to ${label}. Tests on ${label} are paid for with your key, so you now pay instead of test takers.`,
      );
    } else {
      setTemplateStatus(`Switched to ${label}: models and keys now come from ${label}.`);
    }
  }

  function applyConfig(config: StudyTemplateConfig, catalog: CatalogModel[]) {
    setRequireSeb(config.requireSeb ?? false);
    const configEndpoint = endpointOf(config);
    endpointDefaultPending.current = !config.endpoint;
    setEndpoint(configEndpoint);
    setPdfEngine(config.pdfEngine);
    setMaterialKind(materialKindOf(config));
    setBlocks(config.blocks);
    setCountDrafts({});
    setPoolSizeDrafts({});
    setOverallLimitMinutes(
      config.overallTimeLimitSeconds ? String(Math.round(config.overallTimeLimitSeconds / 60)) : "",
    );
    // A setup saved before grading instructions existed starts from the defaults; one whose box
    // was deliberately emptied stays empty.
    setGradingInstructions(config.gradingInstructions ?? DEFAULT_GRADING_INSTRUCTIONS);
    if (configEndpoint !== catalogEndpoint.current) {
      // The other endpoint's catalog loads next; its model is picked once it arrives.
      pendingModelId.current = config.modelId || null;
      return true;
    }
    const match = catalog.find((model) => model.id === config.modelId);
    if (match) {
      setSelectedModel(match);
      setModelSearch(match.name);
    }
    return Boolean(match);
  }

  useEffect(() => {
    if (!canAdministerTests) return;
    let active = true;
    Promise.all([
      fetch("/api/templates").then(async (response) => {
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error ?? "Unable to load templates.");
        return payload as {
          templates: StudyTemplateSummary[];
          draft: StudyTemplateConfig | null;
        };
      }),
      completeOpenRouterOAuth().catch((caught) => {
        if (active) reportError(caught, "Unable to connect the OpenRouter key.");
        return null;
      }),
      fetchCatalog("openrouter"),
    ])
      .then(([stored, connected, catalog]) => {
        if (!active) return;
        setModels(catalog);
        // OpenRouter sign-in keys live in the browser. A setup saved for an institution endpoint
        // has that endpoint's catalog loaded once the configuration is applied.
        if (endpointOf(stored.draft) === "openrouter") {
          if (connected && "key" in connected) {
            void loadModelCatalog(connected.key, "oauth");
          } else {
            const browserKey = readBrowserOpenRouterKey(username);
            if (browserKey) {
              void loadModelCatalog(browserKey.key, "oauth");
            }
          }
        }
        if (!stored.draft) endpointDefaultPending.current = true;
        setTemplates(stored.templates ?? []);

        // Preserve real edits, but replace the untouched starter used before the public
        // default template existed.
        const legacyDraft = stored.draft && isLegacyStarterTemplate(stored.draft);
        const draft = legacyDraft
          ? createDefaultStudyTemplate(stored.draft?.modelId ?? "")
          : stored.draft;
        const restoredModel = draft ? applyConfig(draft, catalog) : false;
        if (!restoredModel && catalog.length) {
          const preferred = preferredModel(catalog);
          setSelectedModel(preferred);
          setModelSearch(preferred?.name ?? "");
        }
        if (legacyDraft) {
          setTemplateStatus(
            "Updated the old starter configuration to the standard default template.",
          );
        } else if (!stored.draft) {
          setTemplateStatus(
            "Starting from the standard default template. Edit any setting below.",
          );
        }
      })
      .catch((caught) => {
        if (active) setError(userFacingMessage(caught, "Unable to initialize."));
      })
      .finally(() => {
        if (!active) return;
        setLoadingModels(false);
        setRestored(true);
      });
    return () => {
      active = false;
    };
  }, [canAdministerTests]);

  // Autosave the working configuration so a reload or a server restart resumes it.
  useEffect(() => {
    if (!canAdministerTests || !restored) return;
    const timer = window.setTimeout(() => {
      void fetch("/api/templates", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: currentConfig }),
      }).catch(() => {
        // The draft is a convenience; a failed autosave must not interrupt setup.
      });
    }, 600);
    return () => window.clearTimeout(timer);
  }, [currentConfig, restored, canAdministerTests]);

  useEffect(() => {
    if (
      !institution &&
      pdfEngine === "native" &&
      selectedModel &&
      !selectedModel.inputModalities.includes("file")
    ) {
      setPdfEngine("cloudflare-ai");
    }
  }, [institution, pdfEngine, selectedModel]);

  // A grouped user whose setup names no endpoint starts on their institution; an endpoint the user
  // may no longer use (removed from their group) falls back to OpenRouter.
  useEffect(() => {
    if (!restored || !endpoints) return;
    if (!endpoints.some((entry) => entry.id === endpoint)) {
      setEndpoint("openrouter");
      setTemplateStatus("Your account is no longer set up for that endpoint, so this setup now uses OpenRouter.");
    } else if (endpointDefaultPending.current && endpoints.length > 1 && apiKeyPayer === "creator") {
      setEndpoint(endpoints[1].id);
    }
    endpointDefaultPending.current = false;
  }, [restored, endpoints, endpoint, apiKeyPayer]);

  // Loads the chosen endpoint's catalog after a switch, keeping the model a restored setup named.
  useEffect(() => {
    if (!restored || catalogEndpoint.current === endpoint) return;
    const requested = endpoint;
    catalogEndpoint.current = requested;
    setLoadingModels(true);
    void fetchCatalog(requested)
      .then((catalog) => {
        // A later switch owns the list now.
        if (catalogEndpoint.current !== requested) return;
        setModels(catalog);
        const wanted = pendingModelId.current;
        pendingModelId.current = null;
        const next = (wanted && catalog.find((model) => model.id === wanted)) || preferredModel(catalog);
        setSelectedModel(next);
        setModelSearch(next?.name ?? "");
      })
      .finally(() => {
        if (catalogEndpoint.current === requested) setLoadingModels(false);
      });
  }, [endpoint, restored]);

  // An institution's catalog is read with the creator's stored key, so it is read again when that
  // key is saved or removed.
  useEffect(() => {
    if (!institution) return;
    const listener = () => {
      const requested = endpoint;
      void fetchCatalog(requested).then((catalog) => {
        if (catalogEndpoint.current !== requested) return;
        setModels(catalog);
        setSelectedModel((current) => {
          const next = (current && catalog.find((model) => model.id === current.id)) || preferredModel(catalog);
          setModelSearch(next?.name ?? "");
          return next;
        });
      });
    };
    window.addEventListener("grecaptcha:openrouter-credential-changed", listener);
    return () => window.removeEventListener("grecaptcha:openrouter-credential-changed", listener);
  }, [institution, endpoint]);

  async function loadModelCatalog(
    requestedKey: string,
    requestedSource: KeySource,
  ) {
    if (!requestedKey) {
      setError("Paste or connect an OpenRouter API key before loading models.");
      return;
    }
    setLoadingModels(true);
    setError("");
    try {
      const keyForRequest =
        requestedSource === "oauth"
          ? (await validateBrowserOpenRouterKey()).key
          : requestedKey;
      const response = await fetch("/api/openrouter/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ openrouterApiKey: keyForRequest, keySource: requestedSource }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Unable to load models.");
      // Browser keys are OpenRouter's; a switch to an institution meanwhile owns the list.
      if (catalogEndpoint.current !== "openrouter") return;
      const catalog = withFeaturedModels(payload.models as CatalogModel[]);
      setModels(catalog);
      const refreshedSelection = selectedModel
        ? catalog.find((model) => model.id === selectedModel.id) ?? selectedModel
        : preferredModel(catalog);
      setSelectedModel(refreshedSelection);
      setModelSearch(refreshedSelection?.name ?? "");
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to load models."));
    } finally {
      setLoadingModels(false);
    }
  }

  const refreshCatalog = useCallback(async () => {
    const [createdResult, attemptsResult, mineResult] = await Promise.allSettled([
      canAdministerTests ? fetch("/api/created-tests").then((response) => response.json()) : Promise.resolve(null),
      canAdministerTests ? fetch("/api/attempts").then((response) => response.json()) : Promise.resolve(null),
      fetch("/api/attempts/mine").then((response) => response.json()),
    ]);
    if (createdResult.status === "fulfilled" && createdResult.value?.tests) {
      setCreatedTests(createdResult.value?.tests as CreatedTestEntry[]);
    }
    if (attemptsResult.status === "fulfilled" && attemptsResult.value?.attempts) {
      setAttemptList(attemptsResult.value?.attempts as AttemptListEntry[]);
    }
    if (mineResult.status === "fulfilled" && mineResult.value.attempts) {
      setMyAssessments(mineResult.value.attempts as AttemptListEntry[]);
    }
  }, [canAdministerTests]);

  const onAttemptImported = useCallback((questionSetId: string) => {
    setExpandedTestIds((current) => new Set([...current, questionSetId]));
    void refreshCatalog();
    void fetch(`/api/question-sets/${encodeURIComponent(questionSetId)}`)
      .then(async (response) => {
        if (!response.ok) return;
        const { overview } = await response.json() as { overview: QuestionSetOverview };
        setSetOverview((current) => current?.id === questionSetId
          ? { ...current, attemptCount: overview.attemptCount }
          : current);
      })
      .catch(() => undefined);
  }, [refreshCatalog]);

  // Reload the lists whenever a browsing tab is opened, so a set generated moments ago and
  // an attempt just answered on this laptop both appear without a page refresh.
  useEffect(() => {
    void refreshCatalog();
  }, [mode, refreshCatalog]);

  const sortedCreatedTests = useMemo(
    () =>
      sortCatalog(createdTests, catalogSort, {
        name: (test) => test.name,
        date: (test) => test.createdAt,
        attempts: (test) => test.attempts.length,
      }),
    [createdTests, catalogSort],
  );

  const sortedMyAssessments = useMemo(
    () =>
      sortCatalog(myAssessments, catalogSort, {
        name: (entry) => entry.setLabel,
        date: (entry) => entry.completedAt ?? entry.createdAt,
        score: (entry) => entry.score,
      }),
    [myAssessments, catalogSort],
  );

  const visibleCreatedTests = useMemo(() => {
    const query = catalogSearch.trim().toLowerCase();
    if (!query) return sortedCreatedTests;
    return sortedCreatedTests.filter((test) => {
      const parentMatches = [
        test.name,
        test.modelId,
        test.apiKeyPayer,
        test.materialUploader,
        materialKindLabel(test.materialKind),
        test.id,
      ].some((field) => field.toLowerCase().includes(query));
      return (
        parentMatches ||
        test.attempts.some((entry) =>
          [
            entry.setLabel,
            entry.paperName,
            entry.status,
            entry.id,
            entry.takerUsername ?? "",
          ].some((field) => field.toLowerCase().includes(query)),
        )
      );
    });
  }, [catalogSearch, sortedCreatedTests]);

  const visibleMyAssessments = useMemo(() => {
    const query = catalogSearch.trim().toLowerCase();
    if (!query) return sortedMyAssessments;
    return sortedMyAssessments.filter((entry) =>
      [
        entry.setLabel,
        entry.paperName,
        entry.status,
        materialKindLabel(entry.materialKind),
        entry.id,
      ].some((field) =>
        field.toLowerCase().includes(query),
      ),
    );
  }, [catalogSearch, sortedMyAssessments]);

  async function manageCreatedTestInvitation(test: CreatedTestEntry, revoke = false) {
    setSharingSetId(test.id);
    setShareError("");
    try {
      if (revoke) {
        const response = await fetch(
          `/api/templates/${encodeURIComponent(test.id)}/invite-share`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled: false }),
          },
        );
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error ?? "Unable to revoke the invitation.");
        setTemplates((current) =>
          current.map((template) =>
            template.id === test.id ? { ...template, invitationShareToken: null } : template,
          ),
        );
        setTemplateStatus("Invitation revoked.");
        await refreshCatalog();
        return;
      }

      let participantPath = test.invitationPath;
      if (!participantPath) {
        const isTemplate =
          test.apiKeyPayer !== "creator" || test.materialUploader !== "creator";
        const endpoint =
          !isTemplate
            ? `/api/question-sets/${encodeURIComponent(test.id)}/share`
            : `/api/templates/${encodeURIComponent(test.id)}/invite-share`;
        const response = await fetch(endpoint, {
          method: "POST",
          ...(isTemplate
            ? {
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ enabled: true }),
              }
            : {}),
        });
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error ?? "Unable to create the invitation.");
        participantPath = String(payload.participantPath ?? "");
        if (!participantPath) throw new Error("The invitation link was not returned.");
        if (isTemplate) {
          setTemplates((current) =>
            current.map((template) =>
              template.id === test.id
                ? {
                    ...template,
                    invitationShareToken: payload.invitationShareToken ?? null,
                  }
                : template,
            ),
          );
        }
        await refreshCatalog();
      }
      const link = new URL(participantPath, window.location.origin).toString();
      if (await tryCopyToClipboard(link)) {
        setCopiedSetId(test.id);
        window.setTimeout(() => setCopiedSetId(""), 2_000);
      } else {
        // Refused because the click was too long ago by the time the link was ready; the link
        // now exists, so pressing the button again copies it straight away.
        setShareError(`The link is ready but could not be copied automatically: ${link}`);
      }
    } catch (caught) {
      setShareError(userFacingMessage(caught, "Unable to manage the invitation."));
    } finally {
      setSharingSetId("");
    }
  }

  async function activateAndCopyQuestionSetLink(questionSetId: string): Promise<CreatedNotice> {
    const link = await activateQuestionSetLink(questionSetId);
    return { link, copied: await tryCopyToClipboard(link) };
  }

  async function activateQuestionSetLink(questionSetId: string): Promise<string> {
    const response = await fetch(
      `/api/question-sets/${encodeURIComponent(questionSetId)}/share`,
      { method: "POST" },
    );
    const payload = (await response.json()) as {
      error?: string;
      participantPath?: string;
    };
    if (!response.ok) {
      throw new Error(payload.error ?? "Unable to activate the assessment link.");
    }
    if (!payload.participantPath) {
      throw new Error("The assessment link was not returned.");
    }
    return new URL(payload.participantPath, window.location.origin).toString();
  }

  async function deleteCreatedTest(test: CreatedTestEntry) {
    const count = test.attempts.length;
    const consequence = count
      ? `This also permanently deletes ${count} ${
          count === 1 ? "attempt" : "attempts"
        }, including every answer, grade, timing, and feedback entry.`
      : "No attempts or response data are attached to it.";
    if (
      !window.confirm(
        `Delete the test “${test.name}”?\n\n${consequence}\n\nThis cannot be undone.`,
      )
    ) {
      return;
    }
    setError("");
    try {
      const isTemplate =
        test.apiKeyPayer !== "creator" || test.materialUploader !== "creator";
      const endpoint =
        !isTemplate
          ? `/api/question-sets/${encodeURIComponent(test.id)}`
          : `/api/templates/${encodeURIComponent(test.id)}`;
      const response = await fetch(endpoint, { method: "DELETE" });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Unable to delete the test.");
      if (isTemplate) {
        setTemplates((current) => current.filter((template) => template.id !== test.id));
        if (templateId === test.id) setTemplateId("");
      }
      setExpandedTestIds((current) => {
        const next = new Set(current);
        next.delete(test.id);
        return next;
      });
      setAllowlistOpenTestIds((current) => {
        const next = new Set(current);
        next.delete(test.id);
        return next;
      });
      await refreshCatalog();
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to delete the test."));
    }
  }

  async function deleteAttemptRow(entry: CreatedTestEntry["attempts"][number]) {
    const state =
      entry.status === "graded"
        ? `It is graded${entry.score === null ? "" : ` at ${entry.score}%`}.`
        : `${entry.answeredCount} of ${entry.totalQuestions} questions are answered.`;
    const material = entry.materialKind === "code" ? "code archive" : "PDF";
    const sourceMessage = entry.deletesSet
      ? `This is the last attempt using this question set. Its generated questions and uploaded ${material} will also be deleted.`
      : `The question set and its ${material} will be kept.`;
    if (
      !window.confirm(
        `Delete this attempt of “${entry.setLabel}”?\n\n${state} Its answers, timings, grades, and feedback will be deleted. ${sourceMessage}\n\nThis cannot be undone.`,
      )
    ) {
      return;
    }
    setError("");
    try {
      const response = await fetch(`/api/attempts/${encodeURIComponent(entry.id)}`, {
        method: "DELETE",
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Unable to delete the attempt.");
      await refreshCatalog();
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to delete the attempt."));
    }
  }

  /**
   * Clears an attempt's progress so the same link can be run again from the start.
   *
   * The confirmation spells out what is destroyed rather than asking a bare "are you sure",
   * because none of it is recoverable and a graded attempt loses a whole session's data. It also
   * says what is *kept* — the link and the question order — since that is the reason to reset
   * rather than delete.
   */
  async function resetAttemptRow(row: {
    id: string;
    setLabel: string;
    status: string;
    score: number | null;
    answeredCount: number;
    totalQuestions: number;
  }) {
    const state =
      row.status === "graded"
        ? `It is graded${row.score === null ? "" : ` at ${row.score}%`}. That score and every recorded answer, timing and piece of grader feedback will be destroyed.`
        : `${row.answeredCount} of ${row.totalQuestions} questions are answered. Those answers and their timings will be destroyed.`;
    if (
      !window.confirm(
        `Reset this attempt of \u201c${row.setLabel}\u201d?\n\n${state}\n\nThe question order stays the same, and the attempt can be run again from the beginning.\n\nThis cannot be undone.`,
      )
    ) {
      return;
    }
    setResettingId(row.id);
    setError("");
    try {
      const response = await fetch(`/api/attempts/${encodeURIComponent(row.id)}/reset`, {
        method: "POST",
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Unable to reset the attempt.");
      await refreshCatalog();
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to reset the attempt."));
    } finally {
      setResettingId("");
    }
  }

  /**
   * Arms or disarms a participant link from the list, so several links mailed out in advance
   * can be enabled at the start of a session without opening each attempt.
   */
  async function toggleAttemptLink(entry: { id: string; linkEnabled: boolean }) {
    setTogglingLinkId(entry.id);
    setError("");
    try {
      const response = await fetch(`/api/attempts/${encodeURIComponent(entry.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ linkEnabled: !entry.linkEnabled }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Unable to update the link.");
      const linkEnabled = payload.linkEnabled as boolean;
      setAttemptList((current) =>
        current.map((row) => (row.id === entry.id ? { ...row, linkEnabled } : row)),
      );
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to update the link."));
    } finally {
      setTogglingLinkId("");
    }
  }

  /** Shows whichever screen an attempt is due: its landing page, or the current question. */
  function showEntry(entry: AttemptEntry) {
    if (entry.kind !== "closed" && entry.kind !== "notAllowed") pushLayer("assessment");
    if (entry.kind === "intro") {
      setAttempt(null);
      setIntro(entry.intro);
    } else if (entry.kind === "question") {
      setIntro(null);
      setAttempt(entry.attempt);
    } else if (entry.kind === "result") {
      setIntro(null);
      setAttempt(null);
      setResult(entry.result);
    } else if (entry.kind === "pending") {
      setIntro(null);
      setAttempt(null);
      setOutline(null);
      setError("This assessment is awaiting evaluation.");
    } else {
      setError(entry.message);
    }
  }

  /**
   * Opens one attempt from its plan page. Lands on the Start page for an attempt nobody has
   * begun, and resumes mid-question for one already under way, whose clock is already running.
   */
  async function beginAttempt(attemptId: string) {
    const entry = await loadAttemptEntry(attemptId);
    showEntry(entry);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /** Start pressed on a landing page: this is the request that stamps question one's clock. */
  async function startFromIntro(attemptId: string) {
    const entry = await serveAttempt(attemptId);
    showEntry(entry);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /**
   * Records a screen opening on top of the dashboard.
   *
   * The assessment layer covers the landing page, the questions and the results together: they are
   * one act on one attempt, and going "back" from a graded result to the question that produced it
   * would mean nothing. Moving between them replaces the screen without adding an entry, which is
   * what keeps the stack and the history the same depth.
   */
  const pushLayer = useCallback((kind: "overview" | "outline" | "assessment") => {
    if (kind === "assessment" && layers.current.includes("assessment")) return;
    layers.current = [...layers.current, kind];
    window.history.pushState({ rcDepth: layers.current.length }, "");
  }, []);

  /** Closes the topmost screen. Precedence matches the render order, so it peels one layer. */
  const closeTopLayer = useCallback(() => {
    const kind = layers.current[layers.current.length - 1];
    layers.current = layers.current.slice(0, -1);
    if (kind === "overview") {
      setSetOverview(null);
    } else if (kind === "outline") {
      setOutline(null);
    } else {
      setIntro(null);
      setAttempt(null);
      setResult(null);
    }
  }, []);

  /**
   * Unwinds to whatever depth the history entry we landed on describes. A loop rather than a single
   * step, because one `history.go(-n)` traversal fires a single popstate.
   */
  useEffect(() => {
    function onPop(event: PopStateEvent) {
      const target = (event.state as { rcDepth?: number } | null)?.rcDepth ?? 0;
      while (layers.current.length > target) closeTopLayer();
      if (layers.current.length === 0) void refreshCatalog();
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [closeTopLayer, refreshCatalog]);

  /**
   * What the in-app Back buttons do. Rewinding the history rather than clearing state directly
   * means both routes into the dashboard run through the same popstate path, so the stack cannot
   * be left deeper than the history or the other way round.
   */
  const exitToDashboard = useCallback(() => {
    if (layers.current.length > 0) {
      window.history.go(-layers.current.length);
      return;
    }
    void refreshCatalog();
  }, [refreshCatalog]);

  /** Opens a saved set's contents without creating an attempt to see them. */
  /**
   * The question sets behind a created test: its own set when the creator provides the material,
   * otherwise the separate set generated for each taker who has started it.
   */
  function questionSetIdsFor(test: CreatedTestEntry): string[] {
    if (test.apiKeyPayer === "creator" && test.materialUploader === "creator") return [test.id];
    return [...new Set(test.attempts.map((entry) => entry.questionSetId))];
  }

  /** The selected tests for CSV and PDF downloads. */
  function testsToActOn() {
    return createdTests.filter((test) => selectedTestIds.has(test.id));
  }

  function toggleTestSelected(id: string) {
    setSelectedTestIds((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function exportAttempts() {
    const sets = testsToActOn().flatMap(questionSetIdsFor);
    window.location.href = `/api/export/answers?sets=${encodeURIComponent(sets.join(","))}`;
  }

  async function downloadSelectedPdfs() {
    const ids = [...new Set(testsToActOn().flatMap(questionSetIdsFor))];
    setShareError("");
    if (ids.length === 0) {
      setShareError(
        "Nothing to download yet. A test where takers upload their own paper has no questions " +
          "until someone starts it.",
      );
      return;
    }
    setPreparingPdfs(true);
    try {
      await downloadQuestionPdfs({ format: "zip", ids });
    } catch (caught) {
      setShareError(userFacingMessage(caught, "Unable to download the question PDFs."));
    } finally {
      setPreparingPdfs(false);
    }
  }

  async function showSetOverview(id: string) {
    setWorking(true);
    setError("");
    try {
      const response = await fetch(`/api/question-sets/${encodeURIComponent(id)}`);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Unable to load the set.");
      setSetOverview(payload.overview as QuestionSetOverview);
      pushLayer("overview");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to load the set."));
    } finally {
      setWorking(false);
    }
  }

  /** Every entry point lands on the researcher-facing plan, never straight into a question. */
  async function showSummary(attemptId: string) {
    const response = await fetch(`/api/attempts/${encodeURIComponent(attemptId)}/outline`);
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "Unable to load the attempt summary.");
    setOutline(payload.outline as AttemptOutline);
    pushLayer("outline");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function openAttempt(attemptId: string) {
    setWorking(true);
    setError("");
    try {
      await showSummary(attemptId);
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to open the attempt."));
    } finally {
      setWorking(false);
    }
  }

  async function saveTemplate() {
    setTemplateStatus("");
    setError("");
    try {
      const response = await fetch("/api/templates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Only the question configuration: a saved template carries no workflow or allowed users.
        body: JSON.stringify({ name: templateName, config: { ...currentConfig, requireSeb: false } }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Unable to save the template.");
      const saved = payload.template as StudyTemplateSummary;
      setTemplates((current) => [saved, ...current.filter((one) => one.id !== saved.id)]);
      setTemplateId(saved.id);
      setTemplateName("");
      setTemplateStatus(`Saved “${saved.name}”.`);
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to save the template."));
    }
  }

  async function loadTemplate(id: string) {
    setTemplateId(id);
    setTemplateStatus("");
    if (!id) return;
    setError("");
    try {
      const response = await fetch(`/api/templates/${encodeURIComponent(id)}`);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Unable to load the template.");
      // Only the question configuration: the workflow choices and allowed users stay as they are.
      const template = payload.template as { name: string; config: StudyTemplateConfig };
      const matchedModel = applyConfig(template.config, models);
      setTemplateStatus(
        matchedModel
          ? `Loaded “${template.name}”.`
          : `Loaded “${template.name}”. Its model is not in the current catalog, so the model selection was left unchanged.`,
      );
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to load the template."));
    }
  }

  function changeWorkflow(
    nextPayer: ApiKeyPayer = apiKeyPayer,
    nextUploader: MaterialUploader = materialUploader,
  ) {
    if (nextPayer === apiKeyPayer && nextUploader === materialUploader) return;
    setApiKeyPayer(nextPayer);
    setMaterialUploader(nextUploader);
    // Takers may not have institution keys, so a taker-paid test always uses OpenRouter.
    if (nextPayer === "taker" && institution) {
      setEndpoint("openrouter");
      setTemplateStatus(
        `Test takers pay with their own OpenRouter keys, so this test now uses OpenRouter instead of ${endpointLabel}.`,
      );
    }
  }

  async function updateInvitationSharing(
    id: string,
    enabled: boolean,
    copy = true,
  ): Promise<CreatedNotice | null> {
    const response = await fetch(
      `/api/templates/${encodeURIComponent(id)}/invite-share`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      },
    );
    const payload = (await response.json()) as {
      error?: string;
      invitationShareToken?: string | null;
      participantPath?: string | null;
    };
    if (!response.ok) throw new Error(payload.error ?? "Unable to update sharing.");
    setTemplates((current) =>
      current.map((template) =>
        template.id === id
          ? { ...template, invitationShareToken: payload.invitationShareToken ?? null }
          : template,
      ),
    );
    if (payload.participantPath) {
      const link = `${window.location.origin}${payload.participantPath}`;
      // No message here: creating the invitation shows its own "Assessment created" notice.
      return { link, copied: copy && (await tryCopyToClipboard(link)) };
    }
    setTemplateStatus("Invitation revoked.");
    return null;
  }

  async function createInvitationTemplate(
    event: FormEvent<HTMLFormElement>,
    config: StudyTemplateConfig,
  ) {
    event.preventDefault();
    if (!setName.trim()) return setError("Give the test set a name.");
    if (!config.modelId) return setError("Choose a model.");
    if (config.blocks.length === 0) return setError("Add at least one question family.");
    setWorking(true);
    setError("");
    setTemplateStatus("");
    setGenerationNotice(null);
    setBatchNotice(null);
    const form = new FormData(event.currentTarget);
    const oversized = materialUploader === "creator" ? oversizedMaterial(form) : "";
    if (oversized) {
      setWorking(false);
      return setPaperError(oversized);
    }
    try {
      const response = await fetch("/api/templates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: setName,
          config,
          apiKeyPayer,
          materialUploader,
          // Always a new invitation: a loaded question configuration is only its starting point.
          allowlist: takerAllowlistText,
        }),
      });
      const payload = (await response.json()) as {
        error?: string;
        template?: StudyTemplateSummary;
      };
      if (!response.ok || !payload.template) {
        throw new Error(payload.error ?? "Unable to save the invitation.");
      }
      const saved = payload.template;
      setTemplates((current) => [saved, ...current.filter((one) => one.id !== saved.id)]);
      setSetName(saved.name);
      if (materialUploader === "creator") {
        const materialResponse = await fetch(
          `/api/templates/${encodeURIComponent(saved.id)}/material`,
          { method: "POST", body: form },
        );
        const materialPayload = await materialResponse.json();
        if (!materialResponse.ok) {
          throw new Error(materialPayload.error ?? "Unable to save the source material.");
        }
      }
      setGenerationNotice(await updateInvitationSharing(saved.id, true));
    } catch (caught) {
      setError(
        userFacingMessage(caught, "Unable to publish the invitation."),
      );
    } finally {
      setWorking(false);
    }
  }

  /** One invitation per manuscript, each named after the shared name and its manuscript. */
  async function createInvitationBatch(
    event: FormEvent<HTMLFormElement>,
    config: StudyTemplateConfig,
  ) {
    event.preventDefault();
    if (!setName.trim()) return setError("Give the test set a name.");
    if (!config.modelId) return setError("Choose a model.");
    if (config.blocks.length === 0) return setError("Add at least one question family.");
    const form = new FormData(event.currentTarget);
    let items: BatchManuscript[];
    try {
      items = readBatchManuscripts(form);
    } catch (caught) {
      setError("");
      return setPaperError(userFacingMessage(caught, "Unable to read the batch."));
    }
    const names = batchTestNames(setName, items);
    setPaperError("");
    setWorking(true);
    setError("");
    setTemplateStatus("");
    setGenerationNotice(null);
    setBatchNotice(null);
    const outcome: BatchNotice = { created: [], failed: [] };
    for (const [index, item] of items.entries()) {
      const name = names[index];
      setGenerationStatus(`Publishing invitation ${index + 1} of ${items.length}…`);
      let savedId = "";
      try {
        const response = await fetch("/api/templates", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name,
            config,
            apiKeyPayer,
            materialUploader,
            allowlist: takerAllowlistText,
          }),
        });
        const payload = (await response.json()) as {
          error?: string;
          template?: StudyTemplateSummary;
        };
        if (!response.ok || !payload.template) {
          throw new Error(payload.error ?? "Unable to save the invitation.");
        }
        const saved = payload.template;
        savedId = saved.id;
        setTemplates((current) => [saved, ...current.filter((one) => one.id !== saved.id)]);
        const materialResponse = await fetch(
          `/api/templates/${encodeURIComponent(saved.id)}/material`,
          { method: "POST", body: formForManuscript(form, item) },
        );
        const materialPayload = await materialResponse.json();
        if (!materialResponse.ok) {
          throw new Error(materialPayload.error ?? "Unable to save the source material.");
        }
        const shared = await updateInvitationSharing(saved.id, true, false);
        if (!shared) throw new Error("The invitation link was not returned.");
        outcome.created.push({ name, link: shared.link });
      } catch (caught) {
        outcome.failed.push({
          name,
          message: userFacingMessage(caught, "Unable to publish the invitation."),
        });
        // An invitation without its manuscript cannot be taken; remove it so a retry can reuse
        // the name. Best effort: a failure here leaves it in Tests You've Created to delete.
        if (savedId) {
          const removed = await fetch(`/api/templates/${encodeURIComponent(savedId)}`, {
            method: "DELETE",
          }).catch(() => null);
          if (removed?.ok) {
            setTemplates((current) => current.filter((one) => one.id !== savedId));
          }
        }
      }
    }
    setBatchNotice(outcome);
    setWorking(false);
    setGenerationStatus("");
  }

  async function deleteTemplate() {
    const target = questionTemplates.find((one) => one.id === templateId);
    if (!target) return;
    if (!window.confirm(`Delete the template “${target.name}”? This cannot be undone.`)) {
      return;
    }
    setError("");
    try {
      const response = await fetch(`/api/templates/${encodeURIComponent(target.id)}`, {
        method: "DELETE",
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Unable to delete the template.");
      setTemplates((current) => current.filter((one) => one.id !== target.id));
      setTemplateId("");
      setTemplateStatus(`Deleted “${target.name}”. Your current setup is unchanged.`);
      await refreshCatalog();
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to delete the template."));
    }
  }

  function resetCustomTemplate() {
    const model = selectedModel ?? preferredModel(models);
    // Reset within the chosen kind of material: a codebase resets to the code families.
    const defaults = standardDefaults(materialKind);
    applyConfig(
      {
        ...createDefaultStudyTemplate(model?.id ?? ""),
        endpoint,
        materialKind,
        blocks: defaults.blocks,
        gradingInstructions: defaults.gradingInstructions,
      },
      models,
    );
    setTemplateId("");
    setError("");
    setTemplateStatus(
      materialKind === "code"
        ? "Reset to the standard ten-question codebase template. Your selected model was retained."
        : "Reset to the standard eight-question template. Your selected model was retained.",
    );
  }

  function clearBlocks() {
    if (blocks.length === 0) return;
    const plural = blocks.length === 1 ? "card" : "cards";
    if (
      !window.confirm(
        `Remove all ${blocks.length} question family ${plural}?\n\nTheir prompts, counts, limits and warm-up flags are lost, and the autosaved draft updates immediately. Reload a saved question configuration template to get a configuration back.\n\nThis cannot be undone.`,
      )
    ) {
      return;
    }
    setBlocks([]);
  }

  // Every card folded: the shared control then offers to open them all again.
  const allBlocksCollapsed =
    blocks.length > 0 && blocks.every((block) => collapsedBlocks.has(block.id));

  function toggleAllBlocksCollapsed() {
    setCollapsedBlocks(
      allBlocksCollapsed ? new Set() : new Set(blocks.map((block) => block.id)),
    );
  }

  function toggleBlockCollapsed(id: string) {
    setCollapsedBlocks((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function updateBlock(id: string, patch: Partial<QuestionBlockConfig>) {
    setBlocks((current) =>
      current.map((block) =>
        block.id === id ? ({ ...block, ...patch } as QuestionBlockConfig) : block,
      ),
    );
  }

  /**
   * Reports a failure as a notification. Key problems are kept apart (`keyError`) so that saving or
   * connecting a new key clears them.
   */
  function reportError(caught: unknown, fallback: string) {
    const message = userFacingMessage(caught, fallback);
    if (isOpenRouterError(caught) && apiKeyPayer === "creator") setKeyError(message);
    else setError(message);
  }

  /** The generation settings every question set request carries, beside its manuscript. */
  function setGenerationFields(form: FormData, config: StudyTemplateConfig, name: string) {
    form.set("modelId", config.modelId);
    form.set("endpoint", endpointOf(config));
    form.set("pdfEngine", config.pdfEngine);
    form.set("materialKind", materialKindOf(config));
    form.set("blocks", JSON.stringify(config.blocks));
    form.set("randomize", "false");
    form.set(
      "overallTimeLimitSeconds",
      config.overallTimeLimitSeconds === null
        ? ""
        : String(config.overallTimeLimitSeconds),
    );
    form.set("name", name);
    form.set("takerAllowlist", takerAllowlistText);
    form.set("gradingInstructions", config.gradingInstructions ?? "");
    form.set("apiKeyPayer", apiKeyPayer);
    form.set("materialUploader", materialUploader);
    if (templateId) form.set("sourceTemplateId", templateId);
  }

  /**
   * One question set per manuscript, generated one after another: the server runs at most one
   * generation per account at a time, so each manuscript is sent once the previous one is done.
   */
  async function generateBatch(
    event: FormEvent<HTMLFormElement>,
    config: StudyTemplateConfig,
  ) {
    event.preventDefault();
    if (!config.modelId) return setError("No compatible model is available.");
    if (config.blocks.length === 0) return setError("Add at least one question family.");
    const form = new FormData(event.currentTarget);
    let items: BatchManuscript[];
    try {
      items = readBatchManuscripts(form);
    } catch (caught) {
      setError("");
      return setPaperError(userFacingMessage(caught, "Unable to read the batch."));
    }
    const names = batchTestNames(setName, items);
    setPaperError("");
    setWorking(true);
    setGenerationNotice(null);
    setBatchNotice(null);
    setFailedGenerationJobId("");
    setError("");
    setKeyError("");
    const outcome: BatchNotice = { created: [], failed: [] };
    try {
      for (const [index, item] of items.entries()) {
        const name = names[index];
        const failed = outcome.failed.length;
        const prefix = `Test ${index + 1} of ${items.length}${failed ? ` (${failed} failed)` : ""}`;
        setGenerationStatus(
          item.kind === "link"
            ? `${prefix}: fetching the linked PDF…`
            : item.kind === "repo"
              ? `${prefix}: downloading the repository…`
              : `${prefix}: uploading…`,
        );
        const itemForm = formForManuscript(form, item);
        // Without a shared name, each test is named after its PDF by the server, as for one.
        setGenerationFields(itemForm, config, setName.trim() ? name : "");
        try {
          const response = await fetch("/api/question-sets", { method: "POST", body: itemForm });
          const payload = await response.json();
          if (!response.ok) throw errorFromPayload(payload, "Unable to generate questions.");
          const jobId = String(payload.jobId ?? "");
          if (!jobId) throw new Error("The generation job was not created.");
          let questionSetId = "";
          while (!questionSetId) {
            await new Promise((resolve) => window.setTimeout(resolve, 1_000));
            const jobResponse = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
            const jobPayload = await jobResponse.json();
            if (!jobResponse.ok) throw errorFromPayload(jobPayload, "Unable to check generation.");
            const job = jobPayload.job as {
              status: string;
              progressCurrent: number;
              progressTotal: number;
              error?: string;
              errorSource?: string;
              result?: { questionSetId?: string };
            };
            setGenerationStatus(
              job.status === "running"
                ? `${prefix}: generating block ${Math.min(job.progressCurrent + 1, job.progressTotal)} of ${job.progressTotal}…`
                : `${prefix}: waiting for a generation worker…`,
            );
            if (job.status === "failed") throw errorFromPayload(job, "Question generation failed.");
            if (job.status === "completed") {
              questionSetId = String(job.result?.questionSetId ?? "");
              if (!questionSetId) throw new Error("Generation completed without a question set.");
            }
          }
          outcome.created.push({ name, link: await activateQuestionSetLink(questionSetId) });
        } catch (caught) {
          outcome.failed.push({
            name,
            message: userFacingMessage(caught, "Question generation failed."),
          });
          // A key problem fails every manuscript the same way, so stop rather than repeat it,
          // and list the manuscripts never sent so the tally still covers the whole batch.
          if (isOpenRouterError(caught)) {
            for (const skipped of names.slice(index + 1)) {
              outcome.failed.push({
                name: skipped,
                message: "Not sent: the batch stopped after an OpenRouter error (see API Access).",
              });
            }
            throw caught;
          }
        }
      }
    } catch (caught) {
      reportError(caught, "Question generation failed.");
    } finally {
      await refreshCatalog().catch(() => undefined);
      if (outcome.created.length || outcome.failed.length) setBatchNotice(outcome);
      setWorking(false);
      setGenerationStatus("");
    }
  }

  async function generateSet(
    event: FormEvent<HTMLFormElement>,
    config: StudyTemplateConfig,
  ) {
    event.preventDefault();
    if (!config.modelId) return setError("No compatible model is available.");
    if (config.blocks.length === 0) return setError("Add at least one question family.");
    const form = new FormData(event.currentTarget);
    const oversized = oversizedMaterial(form);
    if (oversized) {
      setError("");
      return setPaperError(oversized);
    }
    setPaperError("");
    setWorking(true);
    // A linked PDF is downloaded by the server before the job is queued, which can take a moment.
    setGenerationStatus(
      form.get("paperUrl")
        ? "Fetching the linked PDF…"
        : form.get("repoUrl")
          ? "Downloading the repository…"
          : form.get("codebase")
          ? "Unpacking the codebase…"
          : "Queued for generation…",
    );
    setGenerationNotice(null);
    setBatchNotice(null);
    setError("");
    setKeyError("");
    setGenerationFields(form, config, setName);
    let jobId = "";
    try {
      const response = await fetch("/api/question-sets", { method: "POST", body: form });
      const payload = await response.json();
      if (!response.ok) throw errorFromPayload(payload, "Unable to generate questions.");
      jobId = String(payload.jobId ?? "");
      if (!jobId) throw new Error("The generation job was not created.");
      let generatedQuestionSetId = "";
      while (!generatedQuestionSetId) {
        await new Promise((resolve) => window.setTimeout(resolve, 1_000));
        const jobResponse = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
        const jobPayload = await jobResponse.json();
        if (!jobResponse.ok) throw errorFromPayload(jobPayload, "Unable to check generation.");
        const job = jobPayload.job as {
          status: string;
          progressCurrent: number;
          progressTotal: number;
          error?: string;
          errorSource?: string;
          result?: { questionSetId?: string };
        };
        setGenerationStatus(
          job.status === "running"
            ? `Generating block ${Math.min(job.progressCurrent + 1, job.progressTotal)} of ${job.progressTotal}…`
            : "Waiting for a generation worker…",
        );
        if (job.status === "failed") throw errorFromPayload(job, "Question generation failed.");
        if (job.status === "completed") {
          generatedQuestionSetId = String(job.result?.questionSetId ?? "");
          if (!generatedQuestionSetId) {
            throw new Error("Generation completed without a question set.");
          }
        }
      }
      const created = await activateAndCopyQuestionSetLink(generatedQuestionSetId);
      await refreshCatalog();
      setFailedGenerationJobId("");
      setGenerationNotice(created);
    } catch (caught) {
      if (jobId) setFailedGenerationJobId(jobId);
      reportError(caught, "Question generation failed.");
    } finally {
      setWorking(false);
      setGenerationStatus("");
    }
  }

  async function retryGeneration() {
    if (!failedGenerationJobId) return;
    setWorking(true);
    setError("");
    setKeyError("");
    setGenerationNotice(null);
    try {
      const response = await fetch(
        `/api/jobs/${encodeURIComponent(failedGenerationJobId)}/retry`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      const payload = await response.json();
      if (!response.ok) throw errorFromPayload(payload, "Unable to retry generation.");
      let generatedQuestionSetId = "";
      while (!generatedQuestionSetId) {
        await new Promise((resolve) => window.setTimeout(resolve, 1_000));
        const jobResponse = await fetch(
          `/api/jobs/${encodeURIComponent(failedGenerationJobId)}`,
        );
        const jobPayload = await jobResponse.json();
        if (!jobResponse.ok) throw errorFromPayload(jobPayload, "Unable to check generation.");
        const job = jobPayload.job as {
          status: string;
          error?: string;
          errorSource?: string;
          result?: { questionSetId?: string };
        };
        if (job.status === "failed") throw errorFromPayload(job, "Question generation failed.");
        if (job.status === "completed") {
          generatedQuestionSetId = String(job.result?.questionSetId ?? "");
          if (!generatedQuestionSetId) {
            throw new Error("Generation completed without a question set.");
          }
        }
      }
      const created = await activateAndCopyQuestionSetLink(generatedQuestionSetId);
      await refreshCatalog();
      setGenerationNotice(created);
      setFailedGenerationJobId("");
    } catch (caught) {
      reportError(caught, "Unable to retry generation.");
    } finally {
      setWorking(false);
    }
  }

  async function loadSet(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setWorking(true);
    setError("");
    const form = new FormData(event.currentTarget);
    const id = String(form.get("questionSetId") ?? "").trim();
    try {
      const response = await fetch(`/api/question-sets/${encodeURIComponent(id)}/attempts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Unable to load question set.");
      await showSummary(payload.attemptId as string);
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to load question set."));
    } finally {
      setWorking(false);
    }
  }

  if (result) {
    return (
      <ResultView
        result={result}
        allowAttemptExport={canAdministerTests}
        submittedFeedback={
          outline?.attemptId === result.attemptId ? outline.examineeFeedback : null
        }
        pdfLabel={outline?.attemptId === result.attemptId ? outline.setLabel : undefined}
        onBack={exitToDashboard}
      />
    );
  }
  if (intro) {
    return (
      <AttemptIntroPage
        intro={intro}
        onStart={() => startFromIntro(intro.attemptId)}
      />
    );
  }
  if (attempt) {
    return (
      <QuizWorkspace
        key={attempt.attemptId}
        initialAttempt={attempt}
        allowAttemptExport={canAdministerTests}
        onBack={exitToDashboard}
      />
    );
  }
  if (setOverview) {
    return (
      <SetOverview
        key={setOverview.id}
        overview={setOverview}
        onQuestionsSaved={(updated) => {
          setSetOverview((current) => current?.id === updated.id
            ? { ...current, name: updated.name, label: updated.label, items: updated.items, questionRevision: updated.questionRevision }
            : current);
          setCreatedTests((current) => current.map((test) =>
            test.id === updated.id ? { ...test, name: updated.label } : test,
          ));
          void refreshCatalog();
        }}
        onImported={onAttemptImported}
        onSaved={({ overallTimeLimitSeconds, takerAllowlist }) => {
          // Keep the open page and the list behind it in step without a refetch of either.
          setSetOverview((current) =>
            current
              ? {
                  ...current,
                  overallTimeLimitSeconds,
                  takerAllowlist,
                }
              : current,
          );
          setCreatedTests((current) =>
            current.map((test) =>
              test.id === setOverview.id
                ? {
                    ...test,
                    takerAllowlist,
                  }
                : test,
            ),
          );
        }}
        onBack={exitToDashboard}
      />
    );
  }
  if (outline) {
    return (
      <AttemptSummary
        outline={outline}
        onStart={beginAttempt}
        onResult={(next) => {
          pushLayer("assessment");
          setResult(next);
          window.scrollTo({ top: 0, behavior: "smooth" });
        }}
        onBack={exitToDashboard}
      />
    );
  }


  // Every page-wide message, as notifications floating at the bottom of the window. Problems tied
  // to one control (a file that is too large, a rejected key) stay beside that control.
  const toasts: ToastItem[] = [];
  if (templateStatus) {
    toasts.push({
      id: `status:${templateStatus}`,
      tone: "success",
      content: <p>{templateStatus}</p>,
      onClose: () => setTemplateStatus(""),
    });
  }
  if (generationNotice) {
    toasts.push({
      id: `created:${generationNotice.link}`,
      tone: "success",
      // The new test's link: kept until dismissed, so it is not gone before it is copied.
      persistent: true,
      content: (
        <p>
          {generationNotice.copied ? (
            <>
              Assessment created. A reusable assessment link has been copied to your
              clipboard.
            </>
          ) : (
            <>
              Assessment created. Its reusable assessment link is ready:{" "}
              <span className="notice-link">{generationNotice.link}</span>{" "}
              <button
                className="inline-link"
                type="button"
                onClick={async () => {
                  // This click is the user activation the automatic copy lacked.
                  const copied = await tryCopyToClipboard(generationNotice.link);
                  setGenerationNotice({ ...generationNotice, copied, copyBlocked: !copied });
                }}
              >
                Copy link
              </button>
              .
              {generationNotice.copyBlocked && (
                <>
                  {" "}
                  Your browser did not allow copying to the clipboard, so select the link
                  and copy it yourself.
                </>
              )}
            </>
          )}{" "}
          <button
            className="inline-link"
            type="button"
            onClick={() => {
              setMode("resume");
              // The tabs are at the top; the notice is at the foot of a long form.
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          >
            See Tests You&apos;ve Created
          </button>
        </p>
      ),
      onClose: () => setGenerationNotice(null),
    });
  }
  if (batchNotice) {
    toasts.push({
      id: `batch:${batchNotice.created.map((entry) => entry.link).join(",")}:${batchNotice.failed.length}`,
      tone: batchNotice.created.length === 0 ? "error" : "success",
      persistent: true,
      content: (
        <div className="batch-notice">
          <p>
            {batchNotice.created.length} of{" "}
            {batchNotice.created.length + batchNotice.failed.length}{" "}
            {apiKeyPayer === "creator" && materialUploader === "creator" && !requireSeb
              ? "assessments"
              : "invitations"}{" "}
            created.{" "}
            {batchNotice.created.length > 0 && (
              <button
                className="inline-link"
                type="button"
                onClick={async () => {
                  // Tab-separated, so the list pastes into a spreadsheet as two columns.
                  const copied = await tryCopyToClipboard(
                    batchNotice.created
                      .map((entry) => `${entry.name}\t${entry.link}`)
                      .join("\n"),
                  );
                  setBatchNotice({ ...batchNotice, copied });
                }}
              >
                {batchNotice.copied ? "Links copied" : "Copy all links"}
              </button>
            )}
            {batchNotice.copied === false && (
              <>
                {" "}
                Your browser did not allow copying to the clipboard, so select the links
                and copy them yourself.
              </>
            )}{" "}
            <button
              className="inline-link"
              type="button"
              onClick={() => {
                setMode("resume");
                window.scrollTo({ top: 0, behavior: "smooth" });
              }}
            >
              See Tests You&apos;ve Created
            </button>
          </p>
          {batchNotice.created.length > 0 && (
            <ul className="batch-list">
              {batchNotice.created.map((entry) => (
                <li key={entry.link}>
                  <strong>{entry.name}</strong>{" "}
                  <span className="notice-link">{entry.link}</span>
                </li>
              ))}
            </ul>
          )}
          {batchNotice.failed.length > 0 && (
            <>
              <p className="batch-failed-heading">Not created:</p>
              <ul className="batch-list">
                {batchNotice.failed.map((entry, index) => (
                  <li key={`${entry.name}-${index}`}>
                    <strong>{entry.name}</strong>: {entry.message}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      ),
      onClose: () => setBatchNotice(null),
    });
  }
  for (const notice of panelNotices) {
    toasts.push({
      id: `panel:${notice.id}`,
      tone: notice.tone,
      content: <p>{notice.message}</p>,
      onClose: () => setPanelNotices((current) => current.filter((entry) => entry.id !== notice.id)),
    });
  }
  if (keyError) {
    toasts.push({ id: `key:${keyError}`, tone: "error", content: <p>{keyError}</p>, onClose: () => setKeyError("") });
  }
  if (shareError) {
    toasts.push({
      id: `share:${shareError}`,
      tone: "error",
      content: <p>{shareError}</p>,
      onClose: () => setShareError(""),
    });
  }
  if (error) {
    toasts.push({ id: `error:${error}`, tone: "error", content: <p>{error}</p>, onClose: () => setError("") });
  }
  return (
    <main className="app-shell dashboard-shell">
      <div className="brand">
        <span className="brand-mark">G</span>
        greCAPTCHA
        <span className="account-name">Signed in as {username}</span>
        {/* The landing page, at an address that stays reachable while signed in. */}
        <button
          className="sign-out account-action"
          type="button"
          aria-expanded={!getStartedHidden}
          aria-controls="get-started-guide"
          onClick={() => changeGetStartedHidden(!getStartedHidden)}
        >
          {getStartedHidden ? "Show guide" : "Hide guide"}
        </button>
        <Link className="sign-out account-action account-link" href="/about">
          About
        </Link>
        <Link className="sign-out account-action account-link" href="/account/settings">
          Settings
        </Link>
        <button
          className="sign-out account-action"
          type="button"
          onClick={async () => {
            await fetch("/api/session", { method: "DELETE" });
            window.location.href = "/login";
          }}
        >
          Sign out
        </button>
      </div>
      {!getStartedHidden && (
        <>
          <section
            className="card get-started"
            id="get-started-guide"
            aria-labelledby="get-started-title"
          >
            <h2 id="get-started-title">Get started</h2>
            <ol className="get-started-steps">
              <li>
                <strong>Create.</strong> Generate an assessment in the{" "}
                <em>New question set</em> tab.
              </li>
              <li>
                <strong>Share.</strong> Open <em>Tests You&apos;ve Created</em> to copy a link for
                test takers.
              </li>
              <li>
                <strong>Review.</strong> Open <em>Tests You&apos;ve Created</em> to see attempts
                completed on your exams.
              </li>
            </ol>
            <p className="get-started-taken">
              <strong>Taking an exam?</strong> The <em>Tests You&apos;ve Taken</em> tab shows assessments
              you have taken. Return there to continue an assessment, check whether it has been graded,
              or review your grades and feedback once they are available.
            </p>
          </section>
          <hr className="dashboard-divider" />
        </>
      )}

      <div className="dashboard-main">
      <div className="dashboard-navigation">
        <div className="mode-tabs" role="tablist" aria-label="Dashboard section">
          <button
            type="button"
            className={mode === "default" || mode === "custom" ? "active" : ""}
            onClick={() => setMode(newSetView)}
          >
            New question set
          </button>
          <button
            type="button"
            className={mode === "resume" ? "active" : ""}
            onClick={() => setMode("resume")}
          >
            Tests You&apos;ve Created
          </button>
          <button
            type="button"
            className={mode === "mine" ? "active" : ""}
            onClick={() => setMode("mine")}
          >
            Tests You&apos;ve Taken
          </button>
        </div>
      </div>
      {!canAdministerTests && mode !== "mine" ? (
        <section className="card form-card">
          <h2>{mfaEnrolled ? "Verify your sign-in to continue" : "Set up passkeys or MFA"}</h2>
          <p className="lede">Multifactor authentication is required to create and manage tests, including private PDFs, answers, and grades. You can still access Tests You&apos;ve Taken.</p>
          <div className="flex flex-wrap gap-2">
            {!mfaEnrolled && <Link className="primary button-link" href="/account/mfa#passkey">Set up a passkey</Link>}
            <Link className="primary button-link" href={mfaEnrolled ? "/login?next=%2F" : "/account/mfa#authenticator"}>
              {mfaEnrolled ? "Sign in with MFA" : "Set up authenticator"}
            </Link>
          </div>
        </section>
      ) : <>
      {(mode === "default" || mode === "custom") && (
        <section
          className={`dashboard-workflow workflow-${
            workflowFor(apiKeyPayer, materialUploader).key
          }`}
          aria-labelledby="workflow-heading"
        >
          <div className="workflow-summary">
            <span className="field-label" id="workflow-heading">Workflow choices</span>
            <WorkflowTag apiKeyPayer={apiKeyPayer} materialUploader={materialUploader} />
            <p className="hint">{workflowFor(apiKeyPayer, materialUploader).description}</p>
          </div>
          <div className="workflow-choice">
            <span className="field-label">Who pays for model use?</span>
            <div className="workflow-toggle" role="radiogroup" aria-label="Who pays for model use">
              <button
                type="button"
                role="radio"
                aria-checked={apiKeyPayer === "creator"}
                className={apiKeyPayer === "creator" ? "active" : ""}
                onClick={() => changeWorkflow("creator", materialUploader)}
              >
                Test creator
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={apiKeyPayer === "taker"}
                className={apiKeyPayer === "taker" ? "active" : ""}
                onClick={() => changeWorkflow("taker", materialUploader)}
              >
                Test taker
              </button>
            </div>
          </div>
          <div className="workflow-choice">
            <span className="field-label">Who uploads source material?</span>
            <div className="workflow-toggle" role="radiogroup" aria-label="Material uploader">
              <button
                type="button"
                role="radio"
                aria-checked={materialUploader === "creator"}
                className={materialUploader === "creator" ? "active" : ""}
                onClick={() => changeWorkflow(apiKeyPayer, "creator")}
              >
                Test creator
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={materialUploader === "taker"}
                className={materialUploader === "taker" ? "active" : ""}
                onClick={() => changeWorkflow(apiKeyPayer, "taker")}
              >
                Test taker
              </button>
            </div>
          </div>
        </section>
      )}
      {(mode === "default" || mode === "custom") && (
        <div className="sub-tabs" role="tablist" aria-label="New question set">
          {(
            [
              ["default", "Basic"],
              ["custom", "Advanced"],
            ] as const
          ).map(([view, label]) => (
            <button
              key={view}
              type="button"
              role="tab"
              aria-selected={mode === view}
              className={mode === view ? "active" : ""}
              onClick={() => {
                setNewSetView(view);
                setMode(view);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {mode === "custom" && (
        <section className="card template-card">
          <div className="template-heading">
            <div>
              <span className="field-label">Question configuration template</span>
              <p className="hint">
                Saves the model, PDF text extractor, time limit, and question families below, for
                either workflow. Your current setup also autosaves between visits.
              </p>
            </div>
          </div>
          <div className="template-controls">
            <div className="field">
              <label htmlFor="templatePicker">Saved templates</label>
              <select
                className="control"
                id="templatePicker"
                value={templateId}
                onChange={(event) => loadTemplate(event.target.value)}
              >
                <option value="">
                  {questionTemplates.length ? "Select a template to load…" : "No saved templates"}
                </option>
                {questionTemplates.map((template) => (
                  <option key={template.id} value={template.id}>
                    {template.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="templateName">
                Save current setup as
                <FieldHint text="Test and template names must be unique within your account." />
              </label>
              <input
                className="control"
                id="templateName"
                value={templateName}
                placeholder="Template name"
                maxLength={120}
                onChange={(event) => setTemplateName(event.target.value)}
              />
            </div>
            <div className="template-buttons">
              <button
                className="secondary"
                type="button"
                onClick={resetCustomTemplate}
              >
                Reset to default template
              </button>
              <button
                className="secondary"
                type="button"
                disabled={!templateName.trim()}
                onClick={saveTemplate}
              >
                Save template
              </button>
              <button
                className="secondary"
                type="button"
                disabled={!templateId}
                onClick={deleteTemplate}
              >
                Delete selected
              </button>
            </div>
          </div>
          <TemplateTransfer
            selectedTemplateId={templateId}
            onImported={(saved) => {
              setTemplates((current) => [saved, ...current.filter((template) => template.id !== saved.id)]);
              setTemplateStatus(`Imported “${saved.name}”.`);
            }}
          />
        </section>
      )}

      {mode === "resume" || mode === "mine" ? (
        <section className="card form-card">
          <div className="catalog-search-row">
            <div className="field">
              <label htmlFor="catalogSearch">
                {mode === "mine" ? "Search tests you’ve taken" : "Search tests you’ve created"}
              </label>
              <input
                className="control"
                id="catalogSearch"
                value={catalogSearch}
                placeholder="Filter by set name, paper, username, or status"
                onChange={(event) => setCatalogSearch(event.target.value)}
              />
            </div>
            <div className="field catalog-sort">
              <label htmlFor="catalogSort">Sort by</label>
              <select
                className="control"
                id="catalogSort"
                // A choice only the other tab offers shows, and sorts, as newest first here.
                value={
                  CATALOG_SORTS[mode].some((option) => option.value === catalogSort)
                    ? catalogSort
                    : "newest"
                }
                onChange={(event) => setCatalogSort(event.target.value as CatalogSort)}
              >
                {CATALOG_SORTS[mode].map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="catalog-toolbar">
            <span className="hint">
              {mode === "mine"
                  ? `${myAssessments.length} ${myAssessments.length === 1 ? "assessment" : "assessments"}`
                  : `${createdTests.length} ${
                      createdTests.length === 1 ? "test" : "tests"
                    } · ${createdTests.reduce(
                      (total, test) => total + test.attempts.length,
                      0,
                    )} attempts`}
            </span>
            {mode === "resume" && (
              <div className="catalog-toolbar-actions">
                {visibleCreatedTests.length > 0 && (
                  <label className="select-all-tests">
                    <input
                      type="checkbox"
                      checked={visibleCreatedTests.every((test) => selectedTestIds.has(test.id))}
                      onChange={(event) =>
                        setSelectedTestIds(
                          event.target.checked
                            ? new Set([
                                ...selectedTestIds,
                                ...visibleCreatedTests.map((test) => test.id),
                              ])
                            : new Set(),
                        )
                      }
                    />
                    Select all
                  </label>
                )}
                <button
                  className="secondary"
                  type="button"
                  // Greyed out until a test is ticked, and while the ticked ones have no attempts.
                  disabled={testsToActOn().every((test) => test.attempts.length === 0)}
                  title={
                    selectedTestIds.size
                      ? "Every attempt on the selected tests, as one CSV file."
                      : "Select one or more tests to export their attempts."
                  }
                  onClick={exportAttempts}
                >
                  Export selected as CSV
                </button>
                <button
                  className="secondary"
                  type="button"
                  disabled={selectedTestIds.size === 0 || preparingPdfs}
                  title={selectedTestIds.size ? undefined : "Select one or more tests to download."}
                  onClick={() => void downloadSelectedPdfs()}
                >
                  {preparingPdfs ? "Preparing PDFs…" : "Download selected PDFs"}
                </button>
              </div>
            )}
          </div>

          {mode === "mine" ? (
            <div className="catalog-list">
              {visibleMyAssessments.length === 0 && (
                <p className="hint catalog-empty">
                  {myAssessments.length
                    ? "No assessment matches that search."
                    : "You have not claimed any shared assessments yet."}
                </p>
              )}
              {visibleMyAssessments.map((entry) => (
                <article className="catalog-row" key={entry.id}>
                  <div className="catalog-main">
                    <div className="catalog-title-row">
                      <strong>{entry.setLabel}</strong>
                      <MaterialTag kind={entry.materialKind} />
                    </div>
                    <span className="catalog-meta">
                      {entry.status === "graded"
                        ? `Graded${entry.score === null ? "" : ` at ${entry.score}%`}`
                        : entry.status === "evaluating"
                          ? "Evaluation running"
                        : entry.status === "submitted"
                          ? "Awaiting evaluation"
                          : "In progress"}{" "}
                      · {new Date(entry.completedAt ?? entry.createdAt).toLocaleString()}
                    </span>
                  </div>
                  <button
                    className="primary"
                    type="button"
                    onClick={() => {
                      window.location.href = `/attempt/${encodeURIComponent(entry.id)}`;
                    }}
                  >
                    {entry.status === "graded"
                      ? "View grade"
                      : entry.status === "evaluating"
                        ? "Check evaluation"
                      : entry.status === "submitted"
                        ? "Check status"
                        : "Continue"}
                  </button>
                </article>
              ))}
            </div>
          ) : (
            <>
              <div className="catalog-list">
                {visibleCreatedTests.length === 0 && (
                  <p className="hint catalog-empty">
                    {createdTests.length
                      ? "No test or attempt matches that search."
                      : "You have not created any tests yet."}
                  </p>
                )}
                {visibleCreatedTests.map((test) => {
                  const expanded = expandedTestIds.has(test.id);
                  const hasInvitation =
                    test.apiKeyPayer !== "creator" || test.materialUploader !== "creator";
                  const allowlistOpen = allowlistOpenTestIds.has(test.id);
                  return (
                    <article
                      className={`created-test workflow-${
                        workflowFor(test.apiKeyPayer, test.materialUploader).key
                      }`}
                      key={test.id}
                    >
                      <div className="catalog-row created-test-parent">
                        <input
                          className="test-select"
                          type="checkbox"
                          aria-label={`Select ${test.name}`}
                          checked={selectedTestIds.has(test.id)}
                          onChange={() => toggleTestSelected(test.id)}
                        />
                        <div className="catalog-main">
                          <div className="catalog-title-row">
                            <strong>{test.name}</strong>
                            <MaterialTag kind={test.materialKind} />
                            <WorkflowTag
                              apiKeyPayer={test.apiKeyPayer}
                              materialUploader={test.materialUploader}
                            />
                            {test.takerAllowlist?.length ? (
                              <span className="pill">
                                Restricted · {test.takerAllowlist.length}
                              </span>
                            ) : null}
                          </div>
                          <span className="catalog-meta">
                            {test.questionCount}{" "}
                            {test.questionCount === 1 ? "question" : "questions"} ·{" "}
                            {test.attempts.length}{" "}
                            {test.attempts.length === 1 ? "attempt" : "attempts"} ·{" "}
                            {test.modelId || "No model selected"} · created{" "}
                            {new Date(test.createdAt).toLocaleString()}
                          </span>
                        </div>
                        <div className="catalog-actions">
                          <button
                            className="secondary"
                            type="button"
                            disabled={sharingSetId === test.id}
                            onClick={() => void manageCreatedTestInvitation(test)}
                          >
                            {sharingSetId === test.id
                              ? "Working…"
                              : copiedSetId === test.id
                                ? "Link copied"
                                : test.invitationEnabled
                                  ? "Copy invitation"
                                  : "Create invitation"}
                          </button>
                          {(test.apiKeyPayer !== "creator" ||
                            test.materialUploader !== "creator") &&
                            test.invitationEnabled && (
                            <button
                              className="secondary"
                              type="button"
                              disabled={sharingSetId === test.id}
                              onClick={() => void manageCreatedTestInvitation(test, true)}
                            >
                              Revoke invitation
                            </button>
                          )}
                          {test.apiKeyPayer === "creator" &&
                            test.materialUploader === "creator" && (
                            <button
                              className="secondary"
                              type="button"
                              disabled={working}
                              onClick={() => void showSetOverview(test.id)}
                            >
                              Overview
                            </button>
                          )}
                          <button
                            className="secondary"
                            type="button"
                            aria-expanded={allowlistOpen}
                            onClick={() =>
                              setAllowlistOpenTestIds((current) => {
                                const next = new Set(current);
                                if (next.has(test.id)) next.delete(test.id);
                                else next.add(test.id);
                                return next;
                              })
                            }
                          >
                            {allowlistOpen ? "Hide users" : "Allowed users"}
                          </button>
                          <button
                            className="secondary"
                            type="button"
                            aria-expanded={expanded}
                            onClick={() =>
                              setExpandedTestIds((current) => {
                                const next = new Set(current);
                                if (next.has(test.id)) next.delete(test.id);
                                else next.add(test.id);
                                return next;
                              })
                            }
                          >
                            {expanded ? "Hide attempts" : "Show attempts"}
                          </button>
                          <button
                            className="secondary danger"
                            type="button"
                            onClick={() => void deleteCreatedTest(test)}
                          >
                            Delete test
                          </button>
                        </div>
                      </div>
                      {allowlistOpen && (
                        <div className="created-test-panel">
                          <CreatedTestAllowlistEditor
                            key={test.id}
                            testId={test.id}
                            resource={hasInvitation ? "template" : "question-set"}
                            allowlist={test.takerAllowlist}
                            onSaved={(next) =>
                              setCreatedTests((current) =>
                                current.map((row) =>
                                  row.id === test.id ? { ...row, takerAllowlist: next } : row,
                                ),
                              )
                            }
                          />
                        </div>
                      )}
                      {expanded && (
                        <div className="created-test-panel">
                          {test.attempts.length === 0 ? (
                            <p className="hint catalog-empty">
                              No one has started this test yet. Copy the invitation to share it.
                            </p>
                          ) : (
                            test.attempts.map((entry) => (
                              <div className="catalog-row created-test-attempt" key={entry.id}>
                                <div className="catalog-main">
                                  <div className="catalog-title-row">
                                    <strong>
                                      {entry.takerUsername
                                        ? `Attempt by ${entry.takerUsername}`
                                        : entry.imported ? "Imported attempt" : "Creator attempt"}
                                    </strong>
                                    <span className="pill">
                                      {entry.status === "graded"
                                        ? `Graded${
                                            entry.score === null ? "" : ` · ${entry.score}%`
                                          }`
                                        : entry.status === "submitted"
                                          ? "Awaiting evaluation"
                                          : "In progress"}
                                    </span>
                                    {entry.disqualification && <span className="pill" title={entry.disqualification}>Disqualified</span>}
                                  </div>
                                  <span className="catalog-meta">
                                    {entry.paperName} · {entry.answeredCount} of{" "}
                                    {entry.totalQuestions} answered ·{" "}
                                    {new Date(entry.createdAt).toLocaleString()}
                                  </span>
                                </div>
                                <div className="catalog-actions">
                                  <button
                                    className="secondary"
                                    type="button"
                                    disabled={working}
                                    onClick={() => void openAttempt(entry.id)}
                                  >
                                    {entry.status === "graded"
                                      ? "View report"
                                      : entry.status === "submitted"
                                        ? entry.imported ? "Review attempt" : "Evaluate"
                                        : entry.answeredCount
                                          ? "Resume"
                                          : "Open"}
                                  </button>
                                  <AttemptJsonExport attemptId={entry.id} />
                                  <AttemptPdfExport attemptId={entry.id} graded={entry.status === "graded"} />
                                  {/* An invitation generates a separate question set for each
                                      taker, so its overview (and print) belongs to the attempt;
                                      a shared set has its Overview button on the test itself. */}
                                  {!(
                                    test.apiKeyPayer === "creator" &&
                                    test.materialUploader === "creator"
                                  ) && (
                                    <button
                                      className="secondary"
                                      type="button"
                                      disabled={working}
                                      onClick={() => void showSetOverview(entry.questionSetId)}
                                    >
                                      Overview
                                    </button>
                                  )}
                                  {!entry.imported && (
                                    <button
                                      className="secondary"
                                      type="button"
                                      disabled={resettingId === entry.id}
                                      title="Clear this attempt's answers and run it again from the start. The question order is kept."
                                      onClick={() => void resetAttemptRow(entry)}
                                    >
                                      {resettingId === entry.id ? "Resetting…" : "Reset"}
                                    </button>
                                  )}
                                  <button
                                    className="secondary danger"
                                    type="button"
                                    onClick={() => void deleteAttemptRow(entry)}
                                  >
                                    Delete attempt
                                  </button>
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </>
          )}
        </section>
      ) : (
        <form
          // Accented in the workflow's colour, so the form being filled in matches the choice.
          className={`card form-card workflow-accent workflow-${
            workflowFor(apiKeyPayer, materialUploader).key
          }`}
          // Stops Firefox restoring control state on reload: it would re-enable the submit button
          // in the server HTML before hydration, which React then reports as a mismatch against
          // the disabled button it renders while no model is selected.
          autoComplete="off"
          onSubmit={(event) => {
            const config = currentConfig;
            const blankQuestion = config.blocks.findIndex(
              (block) => block.type === "fixed_free_response" && !block.prompt.trim(),
            );
            if (blankQuestion >= 0) {
              event.preventDefault();
              const label = config.blocks[blankQuestion].name.trim() || `family ${blankQuestion + 1}`;
              return setError(`Enter question text for ${label}.`);
            }
            // Said here by name rather than left to the server, which refuses it less helpfully.
            const unfinished = config.blocks.find(
              (block) => {
                const rubric = activeFixedRubric(block);
                return Boolean(rubric && fixedRubricProblems(rubric).length > 0);
              },
            );
            if (unfinished) {
              event.preventDefault();
              const index = config.blocks.indexOf(unfinished);
              return setError(
                `Finish the fixed rubric of ${unfinished.name.trim() || `family ${index + 1}`} first: its problems are listed under the rubric.`,
              );
            }
            if (apiKeyPayer === "creator" && materialUploader === "creator" && !requireSeb) {
              return isBatch ? generateBatch(event, config) : generateSet(event, config);
            }
            return isBatch
              ? createInvitationBatch(event, config)
              : createInvitationTemplate(event, config);
          }}
        >
          {apiKeyPayer === "creator" && (
            <ProfessorOpenRouterPanel
              onNotify={notifyFromPanel}
              endpoint={endpoint}
              endpoints={endpoints}
              onEndpointChange={chooseEndpoint}
            />
          )}
          <div className="form-section">
            <div className="form-grid">
              <div className="field full">
                <label htmlFor="setName">
                  Test set name
                  <FieldHint
                    text={
                      isBatch
                        ? apiKeyPayer === "taker"
                          ? "Each test is named with this, followed by its manuscript's file name. Test takers don't see it."
                          : "Each test is named with this, followed by its manuscript's file name. Test takers don't see it. Leave blank to name each test after its PDF."
                        : apiKeyPayer === "taker" || materialUploader === "taker" || requireSeb
                          ? "Identifies this test on your dashboard. Test takers don't see it."
                          : "Identifies this test on your dashboard. Test takers don't see it. Leave blank to use the PDF filename; you can rename it later."
                    }
                  />
                </label>
                <input
                  className="control"
                  id="setName"
                  value={setName}
                  maxLength={120}
                  placeholder="e.g. My test set"
                  onChange={(event) => setSetName(event.target.value)}
                />
              </div>
              <div className="field full">
                <div className="manuscript-heading">
                  <span className="field-label field-label-row">
                    Source material
                    <FieldHint text="Generate questions from a manuscript PDF, or from a codebase to test whether students understand code they wrote." />
                  </span>
                  <div className="manuscript-source" role="radiogroup" aria-label="Source material">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={materialKind === "pdf"}
                      className={materialKind === "pdf" ? "active" : ""}
                      onClick={() => chooseMaterialKind("pdf")}
                    >
                      Manuscript PDF
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={materialKind === "code"}
                      className={materialKind === "code" ? "active" : ""}
                      onClick={() => chooseMaterialKind("code")}
                    >
                      Codebase
                    </button>
                  </div>
                </div>
              </div>
              {materialUploader === "creator" && (
                <>
                  {materialKind === "code" ? (
                    <CodebaseField
                      id="codebase"
                      error={paperError}
                      onError={setPaperError}
                      batch={batchManuscripts}
                      onBatchChange={setBatchManuscripts}
                      pickContributions
                    />
                  ) : (
                    <ManuscriptField
                      id="paper"
                      error={paperError}
                      onError={setPaperError}
                      batch={batchManuscripts}
                      onBatchChange={setBatchManuscripts}
                    />
                  )}
                  {/* A single codebase picks its files inside the codebase field; a batch of
                      codebases has no one file list, so it keeps a written statement. */}
                  {(materialKind !== "code" || isBatch) && (
                    <div className="field full">
                      <label htmlFor="contributions">
                        {materialKind === "code"
                          ? "Which parts of the code did you write?"
                          : "What material can we test on?"}
                        <FieldHint
                          text={
                            materialKind === "code"
                              ? "Used for every codebase in the batch. Questions test only the code named here. Leave blank to test the whole codebase."
                              : "In batch generation, this same statement is used for every manuscript in the batch."
                          }
                        />
                      </label>
                      {/* No length constraint, blank included: with no statement the generator is told
                          there is no declared scope and covers the whole manuscript. */}
                      <textarea
                        className="control"
                        id="contributions"
                        name="contributions"
                        placeholder={
                          materialKind === "code"
                            ? "Name the files, modules, or features that are yours, e.g. src/parser/ and the caching layer in api/cache.py."
                            : "Describe which sections or aspects of the source material the assessment should address."
                        }
                      />
                    </div>
                  )}
                </>
              )}
              {mode === "default" && (
                <div className="field">
                  <label htmlFor="basicOverallLimit">
                    Overall time limit
                    <span className="label-note">minutes</span>
                    <FieldHint text="Once the budget is spent no further question is served and the attempt is graded. Counts the time questions were actually open, so pausing a session costs nothing. Leave blank for no limit." />
                  </label>
                  <input
                    className="control"
                    id="basicOverallLimit"
                    type="number"
                    min={1}
                    max={360}
                    step={1}
                    value={overallLimitMinutes}
                    placeholder="No limit"
                    onChange={(event) => setOverallLimitMinutes(event.target.value)}
                  />
                </div>
              )}
            </div>
          </div>

          <div className="form-section">
            <div className="section-heading section-heading-compact">
              <div>
                <span className="field-label">Proctoring</span>
              </div>
            </div>
            <label className="toggle-row">
              <input type="checkbox" checked={requireSeb} onChange={(event) => setRequireSeb(event.target.checked)} />
              Require Safe Exam Browser
            </label>
            {requireSeb && <p className="hint">Set an overall time limit. This creates an invitation for each participant to take the assessment in SEB. {apiKeyPayer === "creator" ? "Your connected OpenRouter account pays for generation and grading; participants do not need an API key." : "Participants connect OpenRouter before launching SEB."}</p>}
          </div>

          {mode === "custom" && (
          <div className="form-section">
            <div className="section-heading">
              <div>
                <span className="field-label">Question configuration</span>
                <p className="hint">
                  Saved and restored by a question configuration template, independent of the manuscript.
                </p>
              </div>
            </div>
            <div className="form-grid">
            <div className="field full">
              <span className="field-label field-label-row">
                Generator and Evaluator model
                <FieldHint text="Choose a featured model, select See more, or click the magnifying glass to clear the field and search the full catalog." />
              </span>
              <ModelPicker
                models={models}
                selected={selectedModel}
                search={modelSearch}
                open={modelPickerOpen}
                loading={loadingModels}
                providerName={endpointLabel}
                onSearchChange={(value) => {
                  setModelSearch(value);
                  if (value !== selectedModel?.name) setSelectedModel(null);
                }}
                onOpenChange={setModelPickerOpen}
                onSelect={(model) => {
                  setSelectedModel(model);
                  setModelSearch(model.name);
                }}
              />
              <small>
                {institution
                  ? `The models ${endpointLabel} offers. Type to filter them.`
                  : "Featured models are shown first. Click the magnifying glass to clear the field, open the full catalog, and then type to filter it."}
              </small>
            </div>

            {materialKind === "pdf" && !institution && (
            <div className="field full">
              <label htmlFor="pdfEngine">PDF text extractor</label>
              <select
                className="control"
                id="pdfEngine"
                value={pdfEngine}
                onChange={(event) => setPdfEngine(event.target.value as PdfEngine)}
              >
                <option value="native">Native model processing</option>
                <option value="cloudflare-ai">Cloudflare AI — free extraction</option>
                <option value="mistral-ocr">Mistral OCR — paid, best for scans</option>
              </select>
            </div>
            )}

            <div className="field">
              <label htmlFor="overallLimit">
                Overall time limit
                <span className="label-note">minutes</span>
                <FieldHint text="Once the budget is spent no further question is served and the attempt is graded. Counts the time questions were actually open, so pausing a session costs nothing. Leave blank for no limit." />
              </label>
              <input
                className="control"
                id="overallLimit"
                type="number"
                min={1}
                max={360}
                step={1}
                value={overallLimitMinutes}
                placeholder="No limit"
                onChange={(event) => setOverallLimitMinutes(event.target.value)}
              />
            </div>

            <TakerAllowlistField
              id="takerAllowlist"
              value={takerAllowlistText}
              onChange={setTakerAllowlistText}
            />

            <div className="field full">
              <label htmlFor="gradingInstructions">
                Grading instructions
                <FieldHint text="Sent with every free-response grading request for tests made from this setup, alongside each question's rubric. They guide how the rubric is applied but do not change its criteria or points. Saved with the template." />
              </label>
              <textarea
                className="control"
                id="gradingInstructions"
                rows={4}
                maxLength={20_000}
                value={gradingInstructions}
                placeholder="Sent to the grader with every free-response answer, alongside the question's rubric."
                onChange={(event) => setGradingInstructions(event.target.value)}
              />
            </div>

            <div className="full">
              <div className="section-heading section-heading-stacked">
                <div>
                  <span className="field-label">Question families</span>
                </div>
                <div className="add-buttons">
                  <button
                    className="secondary type-fill_blank"
                    type="button"
                    onClick={() => setBlocks((current) => [...current, newBlock("fill_blank")])}
                  >
                    <span className="type-dot" aria-hidden="true" />
                    Add fill-in-the-blank
                  </button>
                  <button
                    className="secondary type-multiple_choice"
                    type="button"
                    onClick={() =>
                      setBlocks((current) => [...current, newBlock("multiple_choice")])
                    }
                  >
                    <span className="type-dot" aria-hidden="true" />
                    Add multiple-choice
                  </button>
                  <button
                    className="secondary type-free_response"
                    type="button"
                    onClick={() => setBlocks((current) => [...current, newBlock("free_response")])}
                  >
                    <span className="type-dot" aria-hidden="true" />
                    Add free-response
                  </button>
                  <button
                    className="secondary type-fixed_free_response"
                    type="button"
                    onClick={() => setBlocks((current) => [...current, newBlock("fixed_free_response")])}
                  >
                    <span className="type-dot" aria-hidden="true" />
                    Add fixed free-response
                  </button>
                  <button
                    className="secondary danger"
                    type="button"
                    disabled={blocks.length === 0}
                    onClick={clearBlocks}
                  >
                    Clear all
                  </button>
                  <button
                    className="collapse-button collapse-all-button"
                    type="button"
                    disabled={blocks.length === 0}
                    aria-expanded={!allBlocksCollapsed}
                    aria-controls={blocks.map((block) => `${block.id}-body`).join(" ")}
                    onClick={toggleAllBlocksCollapsed}
                  >
                    <span className="collapse-chevron" aria-hidden="true" />
                    {allBlocksCollapsed ? "Expand all" : "Collapse all"}
                  </button>
                </div>
              </div>

              <div className="question-blocks">
                {blocks.map((block, index) => (
                  <article
                    className={`question-config type-${block.type}`}
                    key={block.id}
                  >
                    <header>
                      <div>
                        <div className="card-title-row">
                          <span className="question-number">Family {index + 1}</span>
                          <span className={`type-chip type-${block.type}`}>
                            {BLOCK_LABELS[block.type]}
                          </span>
                          {block.warmup && <span className="pill">Warm-up</span>}
                          {collapsedBlocks.has(block.id) && (
                            <span className="collapsed-summary">
                              {block.count} {block.count === 1 ? "question" : "questions"}
                            </span>
                          )}
                        </div>
                        <h3>{block.name.trim() || BLOCK_LABELS[block.type]}</h3>
                      </div>
                      <div className="question-config-actions">
                        <button
                          className="remove-button"
                          type="button"
                          onClick={() =>
                            setBlocks((current) =>
                              current.filter((candidate) => candidate.id !== block.id),
                            )
                          }
                        >
                          Remove
                        </button>
                        <button
                          className="collapse-button"
                          type="button"
                          aria-expanded={!collapsedBlocks.has(block.id)}
                          aria-controls={`${block.id}-body`}
                          onClick={() => toggleBlockCollapsed(block.id)}
                        >
                          <span className="collapse-chevron" aria-hidden="true" />
                          {collapsedBlocks.has(block.id) ? "Expand" : "Collapse"}
                        </button>
                      </div>
                    </header>
                    {!collapsedBlocks.has(block.id) && (
                      <div className="config-grid" id={`${block.id}-body`}>
                        <div className="field">
                          <label htmlFor={`${block.id}-name`}>
                            Card name
                            <FieldHint text="Researcher-facing only. Stored with every question this card generates so answers can be grouped by family. Never shown to the participant." />
                          </label>
                          <input
                            className="control"
                            id={`${block.id}-name`}
                            value={block.name}
                            maxLength={80}
                            placeholder={`e.g. Planted error`}
                            onChange={(event) =>
                              updateBlock(block.id, { name: event.target.value })
                            }
                          />
                        </div>
                        {block.type !== "fixed_free_response" && (
                          <>
                            <div className="field">
                              <label htmlFor={`${block.id}-count`}>Number of questions</label>
                              <input
                                className="control"
                                id={`${block.id}-count`}
                                type="number"
                                min={1}
                                max={30}
                                value={countDrafts[block.id] ?? String(block.count)}
                                onChange={(event) => {
                                  const raw = event.target.value;
                                  if (raw === "") {
                                    setCountDrafts((current) => ({ ...current, [block.id]: "" }));
                                    return;
                                  }
                                  const next = Number(raw);
                                  if (!Number.isInteger(next) || next < 1 || next > 30) {
                                    setCountDrafts((current) => ({ ...current, [block.id]: raw }));
                                    return;
                                  }
                                  setCountDrafts((current) => {
                                    if (!(block.id in current)) return current;
                                    const { [block.id]: _removed, ...rest } = current;
                                    return rest;
                                  });
                                  setPoolSizeDrafts((current) => {
                                    if (!(block.id in current)) return current;
                                    const { [block.id]: _removed, ...rest } = current;
                                    return rest;
                                  });
                                  updateBlock(block.id, {
                                    count: next,
                                    candidatePoolSize: Math.max(block.candidatePoolSize, next),
                                  });
                                }}
                                onBlur={() => {
                                  setCountDrafts((current) => {
                                    if (!(block.id in current)) return current;
                                    const { [block.id]: _removed, ...rest } = current;
                                    return rest;
                                  });
                                }}
                              />
                            </div>
                            <div className="field">
                              <label htmlFor={`${block.id}-candidate-pool`}>
                                Candidate pool size
                                <FieldHint text="The model generates this many candidate questions, then randomly selects the configured number of questions above. A larger pool costs more to generate." />
                              </label>
                              <input
                                className="control"
                                id={`${block.id}-candidate-pool`}
                                type="number"
                                min={block.count}
                                step={1}
                                value={
                                  poolSizeDrafts[block.id] ?? String(block.candidatePoolSize)
                                }
                                onChange={(event) => {
                                  const raw = event.target.value;
                                  if (raw === "") {
                                    setPoolSizeDrafts((current) => ({
                                      ...current,
                                      [block.id]: "",
                                    }));
                                    return;
                                  }
                                  const next = Number(raw);
                                  if (!Number.isInteger(next) || next < block.count) {
                                    setPoolSizeDrafts((current) => ({
                                      ...current,
                                      [block.id]: raw,
                                    }));
                                    return;
                                  }
                                  setPoolSizeDrafts((current) => {
                                    if (!(block.id in current)) return current;
                                    const { [block.id]: _removed, ...rest } = current;
                                    return rest;
                                  });
                                  updateBlock(block.id, { candidatePoolSize: next });
                                }}
                                onBlur={() => {
                                  setPoolSizeDrafts((current) => {
                                    if (!(block.id in current)) return current;
                                    const { [block.id]: _removed, ...rest } = current;
                                    return rest;
                                  });
                                }}
                              />
                            </div>
                          </>
                        )}
                        {block.type === "fill_blank" && (
                          <div className="field">
                            <label htmlFor={`${block.id}-distractors`}>
                              Distractors per blank
                            </label>
                            <input
                              className="control"
                              id={`${block.id}-distractors`}
                              type="number"
                              min={0}
                              max={10}
                              value={block.distractorsPerBlank}
                              onChange={(event) =>
                                updateBlock(block.id, {
                                  distractorsPerBlank: Number(event.target.value),
                                })
                              }
                            />
                          </div>
                        )}
                        {block.type === "multiple_choice" && (
                          <div className="field">
                            <label htmlFor={`${block.id}-options`}>
                              Options per question
                              <FieldHint text="Set 2 for true/false items." />
                            </label>
                            <input
                              className="control"
                              id={`${block.id}-options`}
                              type="number"
                              min={2}
                              max={10}
                              value={block.optionsPerQuestion}
                              onChange={(event) =>
                                updateBlock(block.id, {
                                  optionsPerQuestion: Number(event.target.value),
                                })
                              }
                            />
                          </div>
                        )}
                        <label className="toggle-row full">
                          <input
                            type="checkbox"
                            checked={block.warmup}
                            onChange={(event) =>
                              updateBlock(block.id, { warmup: event.target.checked })
                            }
                          />
                          Warm-up card — asked first and excluded from the overall score
                        </label>
                        {/* A free-response card splits its instructions in two, stacked in the
                            order they are sent; other types have answer keys, not rubrics. */}
                        <div className="field full">
                          <label htmlFor={`${block.id}-prompt`}>
                            {block.type === "fixed_free_response" ? "Question text" : "Question generation prompt"}
                          </label>
                          <textarea
                            className="control prompt-control"
                            id={`${block.id}-prompt`}
                            maxLength={20_000}
                            value={block.prompt}
                            onChange={(event) =>
                              updateBlock(block.id, { prompt: event.target.value })
                            }
                          />
                        </div>
                        {isFreeResponseBlock(block) && (
                          <div className="field full fixed-rubric">
                            <div className="fixed-rubric-head">
                              <span className="field-label field-label-row">
                                {activeFixedRubric(block) ? "Fixed rubric" : "Model-written rubrics"}
                                <FieldHint
                                  text={
                                    activeFixedRubric(block)
                                      ? "This rubric grades every question from the card. Each criterion awards the points of one of its levels. Any rubric summary you provide appears with each question."
                                      : "The model writes a rubric for each question, following the rubric generation prompt."
                                  }
                                />
                              </span>
                              {activeFixedRubric(block) ? (
                                <button
                                  className="inline-link"
                                  type="button"
                                  // The rubric is kept, so switching back restores it as it was.
                                  onClick={() => updateBlock(block.id, { modelWrittenRubric: true })}
                                >
                                  Use model-written rubrics instead
                                </button>
                              ) : (
                                <button
                                  className="inline-link"
                                  type="button"
                                  onClick={() =>
                                    updateBlock(block.id, {
                                      modelWrittenRubric: false,
                                      fixedRubric: block.fixedRubric ?? starterFixedRubric(),
                                    })
                                  }
                                >
                                  {block.fixedRubric
                                    ? "Use the fixed rubric instead"
                                    : "Create a fixed rubric"}
                                </button>
                              )}
                            </div>
                            {activeFixedRubric(block) ? (
                              <FixedRubricEditor
                                id={`${block.id}-rubric`}
                                rubric={block.fixedRubric!}
                                onChange={(fixedRubric) => updateBlock(block.id, { fixedRubric })}
                              />
                            ) : (
                              <div className="field">
                                <label htmlFor={`${block.id}-rubric-prompt`}>
                                  Rubric generation prompt
                                  <FieldHint
                                    text={block.type === "fixed_free_response"
                                      ? "Sent with the question text when the model writes its rubric."
                                      : "Sent to the model right after the question generation prompt, in the same request. Leave blank to put all instructions in the question prompt."}
                                  />
                                </label>
                                <textarea
                                  className="control prompt-control"
                                  id={`${block.id}-rubric-prompt`}
                                  value={block.rubricPrompt}
                                  onChange={(event) =>
                                    updateBlock(block.id, { rubricPrompt: event.target.value })
                                  }
                                />
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                ))}
              </div>
            </div>
            </div>
          </div>
          )}

          {mode === "default" && (
            <div className="default-template-summary">
              <div className="field">
                <span className="field-label field-label-row">
                  Generator and Evaluator model
                  <FieldHint text="Choose a featured model, select See more, or click the magnifying glass to clear the field and search the full catalog." />
                </span>
                <ModelPicker
                  models={models}
                  selected={selectedModel}
                  search={modelSearch}
                  open={modelPickerOpen}
                  loading={loadingModels}
                  providerName={endpointLabel}
                  onSearchChange={(value) => {
                    setModelSearch(value);
                    if (value !== selectedModel?.name) setSelectedModel(null);
                  }}
                  onOpenChange={setModelPickerOpen}
                  onSelect={(model) => {
                    setSelectedModel(model);
                    setModelSearch(model.name);
                  }}
                />
                  <small>
                    {institution
                      ? `The models ${endpointLabel} offers. Type to filter them.`
                      : "Featured models are shown first. Click the magnifying glass to clear the field, open the full catalog, and then type to filter it."}
                  </small>
              </div>
            </div>
          )}

          <div className="submit-row">
            {apiKeyPayer === "creator" &&
              materialUploader === "creator" && !requireSeb &&
              failedGenerationJobId && (
              <button
                className="secondary"
                type="button"
                disabled={working}
                onClick={() => void retryGeneration()}
              >
                Run interrupted generation again
              </button>
            )}
            <button
              className="primary"
              type="submit"
              disabled={
                working ||
                !selectedModel ||
                blocks.length === 0 ||
                ((apiKeyPayer === "taker" || materialUploader === "taker" || requireSeb) &&
                  !setName.trim())
              }
            >
              {working
                ? isBatch
                  ? generationStatus || "Preparing uploads…"
                  : apiKeyPayer === "taker" || materialUploader === "taker" || requireSeb
                    ? "Publishing invitation…"
                    : generationStatus || "Preparing upload…"
                : apiKeyPayer === "taker" || materialUploader === "taker" || requireSeb
                  ? isBatch
                    ? "Create invitations"
                    : "Create and copy invitation"
                  : isBatch
                    ? "Generate question sets"
                    : "Generate question set"}
            </button>
          </div>
        </form>
      )}
      </>}
      </div>
      <ToastStack items={toasts} />
    </main>
  );
}
