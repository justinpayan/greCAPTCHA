"use client";

import { Fragment, type ReactNode } from "react";

import { MathText } from "@/components/quiz/math-text";
import { QuestionPrompt } from "@/components/quiz/question-prompt";
import type { PrintQuestionCode } from "@/lib/print-code-excerpts";
import { paginateForPrint } from "@/lib/print-layout";
import { questionPdfSourceName } from "@/lib/question-pdf-filenames";
import { printBlankNumbers, printChoiceLabel } from "@/lib/printed-question-labels";
import type { QuestionSetOverview, QuestionSetOverviewItem, StoredQuestion } from "@/lib/quiz";

// 31 ruled rows at 8 mm each give a full Letter page of writing space within print margins.
const EXTENDED_ANSWER_ROWS = 31;

function PrintedCode({ code, position }: { code: PrintQuestionCode; position: number }) {
  return (
    <div className="print-code">
      {code.excerpts.map(({ path, startLine, endLine, lines }) => (
        <table className="print-code-excerpt" key={JSON.stringify([path, startLine, endLine])}>
          <colgroup>
            <col className="print-code-gutter" />
            <col />
          </colgroup>
          <thead>
            <tr>
              <th colSpan={2}>
                Question {position} source · <code>{path}</code>
              </th>
            </tr>
          </thead>
          <tbody>
            {lines.map(({ number, text }) => (
              <tr key={number}>
                <td className="print-code-line-number">{number}</td>
                <td><code>{text}</code></td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}
      {code.unavailable && (
        <p className="print-code-note">Some source code for this question is unavailable.</p>
      )}
    </div>
  );
}

function PrintedQuestion({
  item,
  withKey,
  code,
  extendedAnswer,
}: {
  item: QuestionSetOverviewItem;
  withKey: boolean;
  code?: PrintQuestionCode;
  extendedAnswer: boolean;
}) {
  const { question } = item;
  const excerpts = code && <PrintedCode code={code} position={item.position} />;
  return (
    <article className={`print-question print-${question.type}${code?.excerpts.length ? " print-question-with-code" : ""}`}>
      <header className="print-question-head">
        <strong>Question {item.position}</strong>
        {item.warmup && <span>Warm-up · not scored</span>}
      </header>

      {question.type === "multiple_choice" && (
        <>
          <p className="print-prompt">
            <QuestionPrompt text={question.prompt} />
          </p>
          {excerpts}
          <ol className="print-options">
            {question.options.map((option, index) => (
              <li
                key={option.id}
                className={withKey && option.id === question.correctOptionId ? "correct" : ""}
              >
                <span className="print-option-mark" aria-hidden="true" />
                <span className="print-option-letter">{printChoiceLabel(index)}.</span>
                <span>
                  <MathText text={option.label} />
                </span>
              </li>
            ))}
          </ol>
          {withKey && (
            <div className="print-key">
              <strong>
                Answer:{" "}
                {printChoiceLabel(question.options.findIndex((option) => option.id === question.correctOptionId))}
              </strong>{" "}
              <MathText text={question.rationale} />
            </div>
          )}
        </>
      )}

      {question.type === "fill_blank" && (
        <PrintedFill question={question} withKey={withKey} excerpts={excerpts} />
      )}

      {question.type === "free_response" && (
        <>
          <p className="print-prompt">
            <QuestionPrompt text={question.prompt} fixedPrompt={question.fixedPrompt} />
          </p>
          {excerpts}
          {withKey ? (
            <div className="print-key">
              <strong>Rubric.</strong> <MathText text={question.rubric.summary} />
              <ul>
                {question.rubric.criteria.map((criterion) => (
                  <li key={criterion.criterion}>
                    <strong>
                      <MathText text={criterion.criterion} /> ({criterion.points} points).
                    </strong>{" "}
                    <MathText text={criterion.guidance} />
                  </li>
                ))}
              </ul>
              {question.rubric.gradingNote && <MathText text={question.rubric.gradingNote} />}
              {question.rubric.sampleAnswers && (
                <ul>
                  <li>
                    <strong>Sample partial-credit answer.</strong>{" "}
                    <MathText text={question.rubric.sampleAnswers.partial} />
                  </li>
                  <li>
                    <strong>Sample full-credit answer.</strong>{" "}
                    <MathText text={question.rubric.sampleAnswers.full} />
                  </li>
                </ul>
              )}
            </div>
          ) : extendedAnswer ? (
            <table className="print-extended-answer" aria-hidden="true">
              <thead>
                <tr><th>Answer for question {item.position}</th></tr>
              </thead>
              <tbody>
                {Array.from({ length: EXTENDED_ANSWER_ROWS }, (_, index) => (
                  <tr key={index}><td /></tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="print-answer-space" aria-hidden="true" />
          )}
        </>
      )}
    </article>
  );
}

function PrintedFill({
  question,
  withKey,
  excerpts,
}: {
  question: Extract<StoredQuestion, { type: "fill_blank" }>;
  withKey: boolean;
  excerpts: ReactNode;
}) {
  const numbers = printBlankNumbers(question);
  const answers = new Map(question.blanks.map((blank) => [blank.id, blank.answer]));
  // Lettered so a taker writes a letter on each answer line rather than copying the phrase.
  const letterFor = new Map(
    question.choices.map((choice, index) => [choice.id, printChoiceLabel(index)]),
  );
  const answerLetter = new Map(
    question.blanks.map((blank) => [blank.id, letterFor.get(blank.correctChoiceId) ?? "?"]),
  );
  return (
    <>
      <p className="print-prompt print-fill-text">
        {question.segments.map((segment, index) =>
          segment.type === "text" ? (
            <MathText key={index} text={segment.value} />
          ) : (
            <span className="print-blank" key={index}>
              ({numbers.get(segment.blankId)})
            </span>
          ),
        )}
      </p>
      {excerpts}
      <div className="print-word-bank">
        <span className="print-word-bank-label">Word bank</span>
        <ul>
          {question.choices.map((choice) => (
            <li key={choice.id}>
              <span className="print-option-letter">{letterFor.get(choice.id)}.</span>{" "}
              <MathText text={choice.label} />
            </li>
          ))}
        </ul>
      </div>
      {withKey ? (
        <div className="print-key">
          <strong>Answers.</strong>{" "}
          {[...numbers.entries()].map(([blankId, number], index) => (
            <Fragment key={blankId}>
              {index > 0 && "; "}({number}) <strong>{answerLetter.get(blankId)}</strong>,{" "}
              <MathText text={answers.get(blankId) ?? "?"} />
            </Fragment>
          ))}
        </div>
      ) : (
        <ol className="print-blank-answers">
          {[...numbers.values()].map((number) => (
            <li key={number}>
              <span>({number})</span>
              <span className="print-answer-line" aria-hidden="true" />
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

/**
 * The question set laid out for paper: shown only when printing (`@media print`), hidden on
 * screen. Free responses get the page's spare height as writing space on student copies.
 * With `withKey`, each question shows its answer, rationale, or rubric for marking.
 */
export function PrintableQuestionSet({
  overview,
  withKey,
  code,
}: {
  overview: Pick<QuestionSetOverview, "items" | "paperName" | "materialKind" | "testCode">;
  withKey: boolean;
  code?: Record<string, PrintQuestionCode>;
}) {
  const { items } = overview;
  const pages = paginateForPrint(items, withKey);
  return (
    <div className={`print-sheet${withKey ? " print-with-key" : ""}`}>
      {pages.map((page, index) => (
        <section className={`print-page print-page-${page.kind}`} key={index}>
          {index === 0 && (
            <header className="print-cover">
              <div>
                {withKey && <p className="print-eyebrow">Answer key</p>}
                <h1>{questionPdfSourceName(overview).trim() || overview.paperName}</h1>
                {overview.testCode && <p>Test code {overview.testCode}</p>}
                <p className="print-meta">
                  {items.length} question{items.length === 1 ? "" : "s"}
                </p>
              </div>
              {!withKey && (
                <div className="print-taker">
                  <span>
                    Name <span className="print-answer-line" aria-hidden="true" />
                  </span>
                </div>
              )}
            </header>
          )}
          {page.items.map((item) => (
            <PrintedQuestion
              key={item.questionId}
              item={item}
              withKey={withKey}
              code={withKey ? undefined : code?.[item.questionId]}
              extendedAnswer={overview.materialKind === "code"}
            />
          ))}
        </section>
      ))}
    </div>
  );
}
