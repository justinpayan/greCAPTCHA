import { Fragment } from "react";

import { MathText } from "@/components/quiz/math-text";
import { splitCode } from "@/lib/code-text";
import { GRADING_SUMMARY_SEPARATOR, type FixedQuestionPrompt } from "@/lib/quiz";

/**
 * Prose that may quote code. Code is shown verbatim, and only the prose between it goes to the
 * LaTeX renderer. A code block is a span shown as a block, because the question often sits inside
 * a paragraph, where a `<pre>` would be invalid markup.
 */
function PromptText({ text }: { text: string }) {
  const pieces = splitCode(text);
  if (pieces.length === 1 && pieces[0].type === "text") return <MathText text={text} />;
  return (
    <>
      {pieces.map((piece, index) => (
        <Fragment key={index}>
          {piece.type === "text" ? (
            <MathText text={piece.value} />
          ) : piece.type === "inline-code" ? (
            <code className="prompt-inline-code">{piece.value}</code>
          ) : (
            <span className="prompt-code-block" role="figure" aria-label="Code">
              <code>{piece.value}</code>
            </span>
          )}
        </Fragment>
      ))}
    </>
  );
}

/**
 * A question's text. A fixed-rubric question ends with how it is graded, which is set apart on its
 * own line with a gap above it, so the participant does not read it as part of the question.
 */
export function QuestionPrompt({ text, fixedPrompt }: { text: string; fixedPrompt?: FixedQuestionPrompt }) {
  const at = fixedPrompt ? -1 : text.lastIndexOf(GRADING_SUMMARY_SEPARATOR);
  const summary = fixedPrompt?.gradingSummary
    ? GRADING_SUMMARY_SEPARATOR.trimStart() + fixedPrompt.gradingSummary
    : at < 0 ? "" : text.slice(at).trim();
  return (
    <>
      {fixedPrompt ? (
        <span className="fixed-question-text">
          <PromptText text={text} />
        </span>
      ) : (
        <PromptText text={at < 0 ? text : text.slice(0, at)} />
      )}
      {/* A span shown as a block, because the question often sits inside a paragraph. */}
      {summary && (
        <span className="grading-summary">
          <MathText text={summary} />
        </span>
      )}
    </>
  );
}
