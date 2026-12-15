"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { MathText } from "@/components/quiz/math-text";
import { QuestionPrompt } from "@/components/quiz/question-prompt";
import type { AttemptEntry } from "@/lib/attempt-document";
import type { ScanImportResult } from "@/lib/attempt-ocr";
import { downloadAttachment } from "@/lib/download-attachment";
import { printBlankNumbers, printChoiceLabel } from "@/lib/printed-question-labels";
import { draftHasAnswer, type DraftAnswer, type QuestionSetOverview, type QuizChoice, type StoredQuestion } from "@/lib/quiz";
import { MAX_PDF_BYTES, MAX_PDF_LABEL, MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL } from "@/lib/uploads";
import { userFacingMessage } from "@/lib/user-facing-error";

/** `className` restyles the button, e.g. as a text link in a table row; it defaults to a button. */
export function AttemptJsonExport({ attemptId, className }: { attemptId: string; className?: string }) {
  return <AttemptExport attemptId={attemptId} format="JSON" className={className} />;
}

export function AttemptPdfExport({ attemptId, graded, className }: {
  attemptId: string;
  graded: boolean;
  className?: string;
}) {
  return <AttemptExport attemptId={attemptId} format="PDF" disabled={!graded} className={className} />;
}

function AttemptExport({ attemptId, format, disabled = false, className = "secondary" }: {
  attemptId: string;
  format: "JSON" | "PDF";
  disabled?: boolean;
  className?: string;
}) {
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState("");

  async function download() {
    setDownloading(true);
    setError("");
    try {
      const path = `/api/attempts/${encodeURIComponent(attemptId)}/export`;
      const response = await fetch(format === "PDF" ? path + "/pdf" : path);
      if (!response.ok) throw new Error((await response.json()).error ?? "Unable to export the attempt.");
      await downloadAttachment(response, "The download did not include an attempt filename.");
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to export the attempt."));
    } finally {
      setDownloading(false);
    }
  }

  return (
    <>
      <button className={className} type="button" disabled={disabled || downloading}
        title={disabled ? "Grade this attempt to export its report." : undefined}
        onClick={() => void download()}>
        {downloading ? "Exporting…" : `Export ${format}`}
      </button>
      {error && <p className="error" role="alert">{error}</p>}
    </>
  );
}

function PrintedChoiceSelect({
  label, selected, choices, onChange,
}: {
  label: string;
  selected: string | null;
  choices: QuizChoice[];
  onChange: (value: string | null) => void;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} className="control" value={selected ?? ""} onChange={(event) => onChange(event.target.value || null)}>
        <option value="">Unanswered</option>
        {choices.map((item, index) => (
          <option key={item.id} value={item.id}>{printChoiceLabel(index)}. {item.label}</option>
        ))}
      </select>
    </div>
  );
}

function ScanAnswerEditor({
  position, question, answer, onChange,
}: {
  position: number;
  question: StoredQuestion;
  answer: DraftAnswer | null;
  onChange: (answer: DraftAnswer) => void;
}) {
  const responseId = useId();
  const blanks = question.type === "fill_blank" ? printBlankNumbers(question) : null;
  return (
    <fieldset className="card summary-item">
      <legend>Question {position}</legend>
      <p className="item-text">
        {question.type === "fill_blank"
          ? question.segments.map((segment, index) => segment.type === "text"
            ? <MathText key={index} text={segment.value} />
            : <span key={index}>({blanks?.get(segment.blankId)})</span>)
          : <QuestionPrompt text={question.prompt} fixedPrompt={question.type === "free_response" ? question.fixedPrompt : undefined} />}
      </p>
      {question.type === "free_response" && (
        <div className="field">
          <label htmlFor={responseId}>Answer</label>
          <textarea
            id={responseId}
            className="control"
            rows={5}
            maxLength={50_000}
            value={answer?.type === "free_response" ? answer.response : ""}
            onChange={(event) => onChange({ type: question.type, response: event.target.value })}
          />
        </div>
      )}
      {question.type === "multiple_choice" && (
        <PrintedChoiceSelect
          label="Marked choice"
          selected={answer?.type === "multiple_choice" ? answer.optionId : null}
          choices={question.options}
          onChange={(optionId) => onChange({ type: question.type, optionId })}
        />
      )}
      {question.type === "fill_blank" && blanks && [...blanks].map(([blankId, number]) => (
        <PrintedChoiceSelect
          key={blankId}
          label={`Blank ${number}`}
          selected={answer?.type === "fill_blank" ? answer.selections[blankId] ?? null : null}
          choices={question.choices}
          onChange={(choice) => onChange({
            type: question.type,
            selections: { ...(answer?.type === "fill_blank" ? answer.selections : {}), [blankId]: choice },
          })}
        />
      ))}
    </fieldset>
  );
}

type ScanReview = Extract<ScanImportResult, { review: unknown }>["review"];

function storedScan(key: string, value?: string | null) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    if (value !== undefined && value !== null) sessionStorage.setItem(key, value);
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function AttemptImport({
  overview, onImported, initialJobId,
}: {
  overview: Pick<QuestionSetOverview, "id" | "items">;
  onImported: (questionSetId: string) => void;
  initialJobId?: string;
}) {
  const storageKey = `grecaptcha-scan-${overview.id}`;
  const [jobId, setJobId] = useState(() => initialJobId ?? storedScan(storageKey));
  const [open, setOpen] = useState(Boolean(jobId));
  const [file, setFile] = useState<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [pollPaused, setPollPaused] = useState(false);
  const [review, setReview] = useState<ScanReview | null>(null);
  const [drafts, setDrafts] = useState<Record<string, DraftAnswer | null>>({});
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const importUrl = `/api/question-sets/${encodeURIComponent(overview.id)}/attempt-imports`;

  useEffect(() => {
    if (!jobId || review || pollPaused || !open) return;
    const url = `/api/jobs/${encodeURIComponent(jobId)}`;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const response = await fetch(url, { signal: controller.signal });
        const payload = await response.json();
        if (!response.ok) {
          if (response.status === 404) {
            storedScan(storageKey, null);
            setJobId(null);
          }
          throw new Error(payload.error ?? "Unable to check scan progress.");
        }
        if (controller.signal.aborted) return;
        const job = payload.job;
        if (job.type !== "attempt_ocr") {
          storedScan(storageKey, null);
          setJobId(null);
          throw new Error("Scan job not found.");
        }
        if (job.status === "failed" || job.status === "completed") {
          if (job.status === "completed" && job.result?.review) {
            const result = job.result as { review: ScanReview };
            setReview(result.review);
            setDrafts(Object.fromEntries(result.review.document.answers.map(({ questionId, answer }) => [questionId, answer])));
            return;
          }
          storedScan(storageKey, null);
          setJobId(null);
          if (job.status === "failed") throw new Error(job.error ?? "Unable to transcribe the scan.");
          setLabel("");
          setStatus("Scan saved as an ungraded attempt.");
          onImported(overview.id);
          return;
        }
        timer = setTimeout(() => void poll(), 1_000);
      } catch (caught) {
        if (controller.signal.aborted) return;
        setPollPaused(true);
        setError(userFacingMessage(caught, "Unable to check scan progress."));
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [jobId, open, overview.id, onImported, pollPaused, review, storageKey]);

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file) return;
    setBusy(true);
    setError("");
    setStatus("");
    setPollPaused(false);
    try {
      const pdf = file.name.toLowerCase().endsWith(".pdf");
      let request: RequestInit;
      if (pdf) {
        if (file.size > MAX_PDF_BYTES) throw new Error(`The PDF must be ${MAX_PDF_LABEL} or smaller.`);
        const form = new FormData();
        form.append("file", file);
        form.append("participantLabel", label);
        request = { method: "POST", body: form };
      } else {
        if (file.size > MAX_UPLOAD_BYTES) throw new Error(`The JSON file must be ${MAX_UPLOAD_LABEL} or smaller.`);
        let document: unknown;
        try {
          document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()));
        } catch {
          throw new Error("The file is not valid JSON. Choose a UTF-8 attempt JSON document.");
        }
        if (label.trim() && document && typeof document === "object" && !Array.isArray(document)) {
          document = { ...document, participantLabel: label };
        }
        request = {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(document),
        };
      }
      const response = await fetch(importUrl, request);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Unable to import the attempt.");
      setFile(null);
      if (fileInput.current) fileInput.current.value = "";
      if (payload.jobId) {
        storedScan(storageKey, payload.jobId);
        setJobId(payload.jobId);
      } else {
        setLabel("");
        setStatus("Attempt imported.");
        onImported(overview.id);
      }
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to import the attempt."));
    } finally {
      setBusy(false);
    }
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!review || !jobId) return;
    setBusy(true);
    setError("");
    try {
      const answers = review.document.answers.map(({ questionId }): AttemptEntry => {
        const draft = drafts[questionId];
        const answer = draft && draftHasAnswer(draft) ? draft : null;
        return { questionId, answer, disposition: answer ? "answered" : "unanswered" };
      });
      const response = await fetch(`${importUrl}/${encodeURIComponent(jobId)}/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ answers }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Unable to save the scan review.");
      storedScan(storageKey, null);
      setJobId(null);
      setReview(null);
      setLabel("");
      setStatus("Scan saved as an ungraded attempt.");
      onImported(overview.id);
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to save the scan review."));
    } finally {
      setBusy(false);
    }
  }

  function closeReview() {
    storedScan(storageKey, null);
    setJobId(null);
    setReview(null);
    setDrafts({});
    setError("");
  }

  return (
    <section className="card participant-link attempt-import">
      <button className="secondary" type="button" disabled={busy} aria-expanded={open} onClick={() => {
        if (open) setFile(null);
        setOpen(!open);
      }}>
        Import attempt
      </button>
      {open && (
        <>
          {!jobId && (
            <form className="form-grid" onSubmit={(event) => void upload(event)}>
              <label className="field">
                <span>Attempt JSON or scanned PDF</span>
                <input ref={fileInput} className="control" type="file" accept=".json,.pdf,application/json,application/pdf"
                  onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
              </label>
              <label className="field">
                <span>Participant label (optional)</span>
                <input className="control" value={label} maxLength={120} onChange={(event) => setLabel(event.target.value)} />
              </label>
              <div className="set-save-row">
                <button className="primary" type="submit" disabled={!file || busy}>{busy ? "Uploading…" : "Upload attempt"}</button>
              </div>
            </form>
          )}
          {jobId && !review && !pollPaused && <p role="status">Transcribing the scan…</p>}
          {jobId && pollPaused && (
            <button className="secondary" type="button" onClick={() => { setError(""); setPollPaused(false); }}>
              Check scan progress
            </button>
          )}
          {review && (
            <form className="summary-list" onSubmit={(event) => void confirm(event)}>
              <h2>Review scan answers</h2>
              <ul>{review.issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>
              {overview.items.map((item) => (
                <ScanAnswerEditor
                  key={item.questionId}
                  position={item.position}
                  question={item.question}
                  answer={drafts[item.questionId] ?? null}
                  onChange={(answer) => setDrafts((current) => ({ ...current, [item.questionId]: answer }))}
                />
              ))}
              <div className="quiz-actions">
                <button className="primary" type="submit" disabled={busy}>{busy ? "Saving…" : "Save ungraded attempt"}</button>
                <button className="secondary" type="button" disabled={busy} onClick={closeReview}>Dismiss review</button>
              </div>
            </form>
          )}
          {status && <p role="status">{status}</p>}
          {error && <p className="error" role="alert">{error}</p>}
        </>
      )}
    </section>
  );
}
