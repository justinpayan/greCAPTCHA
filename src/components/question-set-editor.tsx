"use client";

import { useEffect, useId, useRef, useState } from "react";

import { FixedRubricEditor } from "@/components/fixed-rubric-editor";
import { MathText } from "@/components/quiz/math-text";
import { QuestionPrompt } from "@/components/quiz/question-prompt";
import type { QuestionChanges } from "@/lib/question-set-edits";
import { GRADING_SUMMARY_SEPARATOR, type QuestionRubricSettings, type QuestionSetOverview, type QuizChoice, type Rubric, type StoredQuestion } from "@/lib/quiz";
import { manualTableFromRubric } from "@/lib/rubric-editing";
import { userFacingMessage } from "@/lib/user-facing-error";

type FreeResponseEdit = Extract<QuestionChanges, { type: "free_response" }>;
type RubricDraft = Omit<Rubric, "criteria"> & {
  criteria: Array<Omit<Rubric["criteria"][number], "allowedPoints"> & { allowedScores: string }>;
};
type RubricSettingsDraft = Omit<QuestionRubricSettings, "model"> & { model?: RubricDraft; manualReviewed?: boolean };
type FreeResponseDraft = {
  type: "free_response";
  prompt: string;
  structuredPrompt: boolean;
  rubricSettings: RubricSettingsDraft;
};
type QuestionDraft = Exclude<QuestionChanges, FreeResponseEdit> | FreeResponseDraft;

function modelDraftFor(rubric: Rubric): RubricDraft {
  return {
    ...rubric,
    criteria: rubric.criteria.map(({ allowedPoints, ...criterion }) => ({
      ...criterion, allowedScores: allowedPoints?.join(", ") ?? "",
    })),
  };
}

function draftFor(question: StoredQuestion): QuestionDraft {
  if (question.type === "multiple_choice") {
    const { type, prompt, options, correctOptionId, rationale } = question;
    return { type, prompt, options, correctOptionId, rationale };
  }
  if (question.type === "fill_blank") {
    const numbers = new Map(question.blanks.map((blank, index) => [blank.id, index + 1]));
    return {
      type: question.type,
      prompt: question.segments.map((segment) => segment.type === "text"
        ? segment.value
        : `{{${numbers.get(segment.blankId)}}}`).join(""),
      choices: question.choices,
      keys: question.blanks.map((blank) => blank.correctChoiceId),
    };
  }
  const settings = question.rubricSettings ?? (question.rubric.fixed
    ? { mode: "manual" as const, manual: manualTableFromRubric(question.rubric), instructions: "", manualNeedsReview: true }
    : { mode: "model" as const, model: question.rubric, instructions: "" });
  const separator = question.rubric.fixed && !question.fixedPrompt ? question.prompt.lastIndexOf(GRADING_SUMMARY_SEPARATOR) : -1;
  return {
    type: question.type,
    prompt: separator < 0 ? question.prompt : question.prompt.slice(0, separator),
    structuredPrompt: Boolean(question.fixedPrompt),
    rubricSettings: { ...settings, model: settings.model && modelDraftFor(settings.model) },
  };
}

function changesFor(draft: QuestionDraft, index: number): QuestionChanges {
  if (draft.type !== "free_response") return draft;
  const { model, manualNeedsReview: _needsReview, ...settings } = draft.rubricSettings;
  return {
    type: draft.type,
    prompt: draft.prompt,
    rubricSettings: {
      ...settings,
      model: model && { ...model, criteria: model.criteria.map(({ allowedScores, ...criterion }) => {
        if (!allowedScores.trim()) return criterion;
        const parts = allowedScores.split(",").map((part) => part.trim());
        if (parts.some((part) => !part || !Number.isFinite(Number(part)))) {
          throw new Error(`Question ${index + 1}. Enter allowed scores as numbers separated by commas.`);
        }
        return { ...criterion, allowedPoints: parts.map(Number) };
      }) },
    },
  };
}

const FAMILY = {
  fill_blank: "Fill in the blank",
  multiple_choice: "Multiple choice",
  free_response: "Free response",
};

function TextField({
  label, value, onChange, rows = 3,
}: {
  label: string; value: string; onChange: (value: string) => void; rows?: number;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <textarea id={id} className="control" rows={rows} value={value} onChange={(event) => onChange(event.target.value)} />
    </div>
  );
}

function AnswerSelect({
  label, value, choices, onChange,
}: {
  label: string; value: string; choices: QuizChoice[]; onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} className="control" value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">Select a choice</option>
        {choices.map((choice, index) => (
          <option key={choice.id} value={choice.id}>{index + 1}. {choice.label}</option>
        ))}
      </select>
    </div>
  );
}

function ChoiceFields({
  choices, onChange, label,
}: {
  choices: QuizChoice[]; onChange: (choices: QuizChoice[]) => void; label: string;
}) {
  return (
    <div className="question-edit-fields">
      {choices.map((choice, index) => (
        <div className="list-toolbar-actions" key={choice.id}>
          <label className="field question-edit-grow">
            <span>{label} {index + 1}</span>
            <input className="control" value={choice.label} onChange={(event) => onChange(choices.map((current) =>
              current.id === choice.id ? { ...current, label: event.target.value } : current,
            ))} />
          </label>
          <button className="secondary" type="button" aria-label={`Remove ${label.toLowerCase()} ${index + 1}`}
            onClick={() => onChange(choices.filter(({ id }) => id !== choice.id))}>Remove</button>
        </div>
      ))}
      <div><button className="secondary" type="button"
        onClick={() => onChange([...choices, { id: crypto.randomUUID(), label: "" }])}>
        Add {label.toLowerCase()}
      </button></div>
    </div>
  );
}

function ModelRubricFields({ rubric, onChange }: {
  rubric: RubricDraft; onChange: (rubric: RubricDraft) => void;
}) {
  function updateCriterion(index: number, patch: Partial<RubricDraft["criteria"][number]>) {
    onChange({ ...rubric, criteria: rubric.criteria.map((criterion, position) =>
      position === index ? { ...criterion, ...patch } : criterion,
    ) });
  }
  return (
    <fieldset className="question-edit-fields">
      <legend>Rubric</legend>
      <TextField label="Rubric summary" value={rubric.summary} onChange={(summary) => onChange({ ...rubric, summary })} />
      <TextField label="Grading note" value={rubric.gradingNote ?? ""} onChange={(gradingNote) => onChange({ ...rubric, gradingNote })} />
      {rubric.criteria.map((criterion, index) => (
        <fieldset className="question-edit-fields" key={index}>
          <legend>Criterion {index + 1}</legend>
          <label className="field">
            <span>Criterion name</span>
            <input className="control" value={criterion.criterion} onChange={(event) => updateCriterion(index, { criterion: event.target.value })} />
          </label>
          <TextField label="Grading guidance" value={criterion.guidance} onChange={(guidance) => updateCriterion(index, { guidance })} />
          <div className="form-grid">
            <label className="field">
              <span>Points</span>
              <input className="control" type="number" step="any" min={0} max={100} value={criterion.points}
                onChange={(event) => updateCriterion(index, { points: Number(event.target.value) })} />
            </label>
            <label className="field">
              <span>Allowed scores (comma separated)</span>
              <input className="control" value={criterion.allowedScores}
                placeholder="Any score within the points"
                onChange={(event) => updateCriterion(index, { allowedScores: event.target.value })} />
            </label>
          </div>
          <div><button className="secondary" type="button" aria-label={`Remove criterion ${index + 1}`}
            onClick={() => onChange({ ...rubric, criteria: rubric.criteria.filter((_, position) => position !== index) })}>
            Remove criterion
          </button></div>
        </fieldset>
      ))}
      <div className="list-toolbar-actions">
        <span className="hint">{Math.round(rubric.criteria.reduce((sum, criterion) => sum + criterion.points, 0) * 1000) / 1000} / 100 points</span>
        <button className="secondary" type="button" onClick={() => onChange({
          ...rubric, criteria: [...rubric.criteria, { criterion: "", guidance: "", points: 0, allowedScores: "" }],
        })}>Add criterion</button>
      </div>
      <details>
        <summary>Sample answers</summary>
        {(["partial", "full"] as const).map((level) => (
          <TextField key={level} label={level === "partial" ? "Partial credit example" : "Full credit example"}
            value={rubric.sampleAnswers?.[level] ?? ""}
            onChange={(value) => {
              const samples = { partial: "", full: "", ...rubric.sampleAnswers, [level]: value };
              onChange({ ...rubric, sampleAnswers: samples.partial || samples.full ? samples : undefined });
            }} />
        ))}
      </details>
    </fieldset>
  );
}

function QuestionFields({ draft, onChange, onGenerate, generating }: {
  draft: QuestionDraft;
  onChange: (draft: QuestionDraft) => void;
  onGenerate: (draft: FreeResponseDraft) => void;
  generating: boolean;
}) {
  const rubricId = useId();
  const settings = draft.type === "free_response" ? draft.rubricSettings : null;
  const manualSummary = settings?.mode === "manual" ? settings.manual?.summary : undefined;
  const structured = draft.type === "free_response" && draft.structuredPrompt;
  const printedPrompt = !structured && manualSummary?.trim() ? draft.prompt + GRADING_SUMMARY_SEPARATOR + manualSummary : draft.prompt;
  return (
    <div className="question-edit-fields">
      <TextField label="Question text" value={draft.prompt} onChange={(prompt) => onChange({ ...draft, prompt })} />
      {draft.type === "fill_blank" && <p className="hint">Keep each blank marker, such as {"{{1}}"}, exactly once. Move the markers to reposition the blanks.</p>}
      <details>
        <summary>Preview question text</summary>
        <div className="question-edit-preview">
          {draft.type === "fill_blank" ? (
            draft.prompt.split(/(\{\{\s*\d+\s*\}\})/).map((part, index) => (
              /^\{\{/.test(part) ? <strong key={index}>[Blank {part.slice(2, -2).trim()}]</strong>
                : <MathText key={index} text={part} />
            ))
          ) : <QuestionPrompt text={printedPrompt} fixedPrompt={structured ? { gradingSummary: manualSummary } : undefined} />}
        </div>
      </details>
      {draft.type === "multiple_choice" && (
        <>
          <ChoiceFields label="Option" choices={draft.options} onChange={(options) => onChange({
            ...draft, options, correctOptionId: options.some(({ id }) => id === draft.correctOptionId) ? draft.correctOptionId : "",
          })} />
          <AnswerSelect label="Correct option" choices={draft.options} value={draft.correctOptionId}
            onChange={(correctOptionId) => onChange({ ...draft, correctOptionId })} />
          <TextField label="Answer explanation" value={draft.rationale} onChange={(rationale) => onChange({ ...draft, rationale })} />
        </>
      )}
      {draft.type === "fill_blank" && (
        <>
          <ChoiceFields label="Word-bank choice" choices={draft.choices} onChange={(choices) => {
            const ids = new Set(choices.map(({ id }) => id));
            onChange({ ...draft, choices, keys: draft.keys.map((key) => ids.has(key) ? key : "") });
          }} />
          {draft.keys.map((key, index) => (
            <AnswerSelect key={index} label={`Correct answer for blank ${index + 1}`} choices={draft.choices} value={key}
              onChange={(value) => onChange({ ...draft, keys: draft.keys.map((current, position) => position === index ? value : current) })} />
          ))}
        </>
      )}
      {draft.type === "free_response" && settings && (
        <div className="fixed-rubric question-edit-fields">
          <div className="fixed-rubric-head">
            <strong>{settings.mode === "manual" ? "Manual rubric" : "Model-written rubric"}</strong>
            <button className="inline-link" type="button" onClick={() => {
              const mode = settings.mode === "manual" ? "model" : "manual";
              const manual = settings.manual ?? (settings.model && manualTableFromRubric(settings.model));
              onChange({ ...draft, rubricSettings: { ...settings, mode, manual: mode === "manual" ? manual : settings.manual } });
            }}>
              {settings.mode === "manual" ? "Use a model-written rubric" : "Use a manual rubric"}
            </button>
          </div>
          {settings.mode === "manual" && settings.manual && (
            <>
              {settings.manualNeedsReview && !settings.manualReviewed && (
                <div className="question-edit-fields">
                  <p className="hint">Review this starting table. The original rubric’s scoring levels could not be recovered exactly.</p>
                  <div><button type="button" className="secondary" onClick={() => onChange({
                    ...draft, rubricSettings: { ...settings, manualReviewed: true },
                  })}>Use this manual table</button></div>
                </div>
              )}
              <FixedRubricEditor id={rubricId} rubric={settings.manual} summaryPlaceholder="Shown to the participant with this question."
                onChange={(manual) => onChange({
                ...draft, rubricSettings: { ...settings, manual },
              })} />
            </>
          )}
          {settings.mode === "model" && (
            <>
              <TextField label="Rubric generation instructions" value={settings.instructions}
                onChange={(instructions) => onChange({ ...draft, rubricSettings: { ...settings, instructions } })} />
              <div><button className="secondary" type="button" disabled={!draft.prompt.trim() || generating}
                onClick={() => onGenerate(draft)}>
                {generating ? "Generating rubric…" : "Generate rubric"}
              </button></div>
              {settings.model && <ModelRubricFields rubric={settings.model} onChange={(model) => onChange({
                ...draft, rubricSettings: { ...settings, model },
              })} />}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function QuestionSetEditor({ overview, onSaved, onCancel }: {
  overview: QuestionSetOverview;
  onSaved: (overview: QuestionSetOverview) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(overview.name);
  const [original] = useState(() => overview.items.map(({ question }) => ({
    id: question.id, draft: draftFor(question),
  })));
  const [items, setItems] = useState(original);
  const [saving, setSaving] = useState(false);
  const [generatingId, setGeneratingId] = useState<string>();
  const generation = useRef<AbortController | null>(null);
  useEffect(() => () => generation.current?.abort(), []);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const nameChanged = name.trim() !== overview.name;
  const questionsChanged = items.length !== original.length || items.some((item, index) => item !== original[index]);
  const busy = saving || generatingId !== undefined;

  async function generateRubric(id: string, draft: FreeResponseDraft) {
    if (generation.current) return;
    const controller = new AbortController();
    generation.current = controller;
    setGeneratingId(id);
    setError("");
    setStatus("");
    try {
      const response = await fetch(`/api/question-sets/${encodeURIComponent(overview.id)}/questions/${encodeURIComponent(id)}/rubric`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedRevision: overview.questionRevision,
          question: draft.prompt,
          instructions: draft.rubricSettings.instructions,
        }),
        signal: controller.signal,
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Unable to generate a rubric.");
      const model = modelDraftFor(payload.rubric as Rubric);
      setItems((current) => current.map((item) => item.id === id ? {
        ...item, draft: { ...draft, rubricSettings: { ...draft.rubricSettings, model } },
      } : item));
      setStatus("Rubric generated. Review it before saving the test.");
    } catch (caught) {
      if (!controller.signal.aborted) setError(userFacingMessage(caught, "Unable to generate a rubric."));
    } finally {
      generation.current = null;
      if (!controller.signal.aborted) setGeneratingId(undefined);
    }
  }

  function move(index: number, offset: number) {
    const target = index + offset;
    setItems((current) => {
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setStatus(`Question ${index + 1} moved to position ${target + 1}.`);
  }

  async function save() {
    setSaving(true);
    setError("");
    try {
      const questions = questionsChanged ? items.map(({ id, draft }, index) => {
        const previous = original.find((item) => item.id === id);
        return JSON.stringify(previous?.draft) === JSON.stringify(draft) ? { id } : { id, changes: changesFor(draft, index) };
      }) : undefined;
      const response = await fetch(`/api/question-sets/${encodeURIComponent(overview.id)}/questions`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: overview.questionRevision, name: nameChanged ? name : undefined, questions }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Unable to save the test.");
      onSaved(payload.overview);
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to save the test."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="summary-list question-edit-fields" aria-label="Edit test">
      <div className="list-toolbar"><h2>Edit test</h2><span>{items.length} questions</span></div>
      <div className="field">
        <label htmlFor="test-edit-name">Test name</label>
        <input className="control" id="test-edit-name" value={name} maxLength={120}
          placeholder={overview.paperName} disabled={busy} onChange={(event) => setName(event.target.value)} />
      </div>
      {items.map(({ id, draft }, index) => (
        <article className="card summary-item question-edit-fields" key={id}>
          <div className="list-toolbar">
            <strong>Question {index + 1} · {FAMILY[draft.type]}</strong>
            <div className="list-toolbar-actions">
              <button className="secondary" type="button" disabled={busy || index === 0}
                aria-label={`Move question ${index + 1} up`} onClick={() => move(index, -1)}>Move up</button>
              <button className="secondary" type="button" disabled={busy || index === items.length - 1}
                aria-label={`Move question ${index + 1} down`} onClick={() => move(index, 1)}>Move down</button>
              <button className="secondary danger" type="button" disabled={busy || items.length === 1}
                aria-label={`Delete question ${index + 1}`} onClick={() => {
                  setItems((current) => current.filter((item) => item.id !== id));
                  setStatus(`Question ${index + 1} removed from the draft.`);
                }}>Delete question</button>
            </div>
          </div>
          <p className="question-edit-excerpt">{draft.prompt}</p>
          <details>
            <summary>Edit question {index + 1}</summary>
            <fieldset disabled={busy} className="question-edit-fields">
              <QuestionFields draft={draft} generating={id === generatingId} onGenerate={(value) => void generateRubric(id, value)}
                onChange={(next) => setItems((current) =>
                current.map((item) => item.id === id ? { ...item, draft: next } : item),
              )} />
            </fieldset>
          </details>
        </article>
      ))}
      {status && <p className="hint" role="status">{status}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="list-toolbar-actions">
        <button className="secondary" type="button" onClick={onCancel} disabled={saving}>Cancel</button>
        <button className="primary" type="button" onClick={() => void save()} disabled={busy || (!nameChanged && !questionsChanged)}>
          {saving ? "Saving…" : "Save test"}
        </button>
      </div>
    </section>
  );
}
