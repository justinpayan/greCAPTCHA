"use client";

import { FieldHint } from "@/components/field-hint";
import { FixedRubricEditor, starterFixedRubric } from "@/components/fixed-rubric-editor";
import { activeFixedRubric, type FixedRubric, type QuestionBlockConfig } from "@/lib/quiz";

export type RubricFamily = Extract<QuestionBlockConfig, { type: "free_response" | "fixed_free_response" }>;
export type RubricPatch = { modelWrittenRubric?: boolean; fixedRubric?: FixedRubric; rubricPrompt?: string };

export function QuestionPromptField({ block, onChange }: {
  block: QuestionBlockConfig;
  onChange?: (prompt: string) => void;
}) {
  return (
    <div className="field full">
      <label htmlFor={`${block.id}-prompt`}>
        {block.type === "fixed_free_response" ? "Question text" : "Question generation prompt"}
      </label>
      <textarea className="control prompt-control" id={`${block.id}-prompt`} maxLength={20_000}
        value={block.prompt} readOnly={!onChange} onChange={(event) => onChange?.(event.target.value)} />
    </div>
  );
}

export function FamilyRubricFields({ block, onChange, editingFolder = false }: {
  block: RubricFamily;
  onChange: (patch: RubricPatch) => void;
  editingFolder?: boolean;
}) {
  const fixed = activeFixedRubric(block);
  const promptHint = editingFolder
    ? "The model uses this prompt to write a rubric for each existing question in the folder."
    : block.type === "fixed_free_response"
      ? "Sent with the question text when the model writes its rubric."
      : "Sent to the model right after the question generation prompt, in the same request. Leave blank to put all instructions in the question prompt.";

  return (
    <div className="field full fixed-rubric">
      <div className="fixed-rubric-head">
        <span className="field-label field-label-row">
          {fixed ? "Fixed rubric" : "Model-written rubrics"}
          <FieldHint text={fixed
            ? editingFolder
              ? "This rubric grades every question from this family across the folder."
              : "This rubric grades every question from the card. Each criterion awards the points of one of its levels. Any rubric summary you provide appears with each question."
            : "The model writes a rubric for each question, following the rubric generation prompt."} />
        </span>
        <button className="inline-link" type="button" onClick={() => onChange(fixed
          ? { modelWrittenRubric: true }
          : { modelWrittenRubric: false, fixedRubric: block.fixedRubric ?? starterFixedRubric() })}>
          {fixed ? "Use model-written rubrics instead" : block.fixedRubric ? "Use the fixed rubric instead" : "Create a fixed rubric"}
        </button>
      </div>
      {fixed ? (
        <FixedRubricEditor id={`${block.id}-rubric`} rubric={fixed}
          onChange={(fixedRubric) => onChange({ fixedRubric })} />
      ) : (
        <div className="field">
          <label htmlFor={`${block.id}-rubric-prompt`}>
            Rubric generation prompt
            <FieldHint text={promptHint} />
          </label>
          <textarea className="control prompt-control" id={`${block.id}-rubric-prompt`} maxLength={20_000}
            value={block.rubricPrompt} onChange={(event) => onChange({ rubricPrompt: event.target.value })} />
        </div>
      )}
    </div>
  );
}
