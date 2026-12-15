"use client";

import { useState } from "react";

import { FieldHint } from "@/components/field-hint";
import { MAX_PDF_BYTES, MAX_PDF_LABEL, pdfTooLargeMessage } from "@/lib/uploads";

/**
 * The manuscript input: either a PDF upload (`paper`) or a link to one (`paperUrl`).
 *
 * Only the chosen input is rendered, so the submitted form carries exactly one of the two fields
 * and the server never has to guess which the researcher meant. A linked PDF is fetched and
 * checked by the server, since most hosts do not let a browser read their files directly.
 *
 * Given `onBatchChange`, it also offers a batch mode: several PDFs (`paper`, repeated) or one link
 * per line (`paperUrls`), each of which the dashboard turns into its own test.
 */
export function ManuscriptField({
  id,
  label = "Manuscript PDF",
  error,
  onError,
  batch = false,
  onBatchChange,
  inline = false,
}: {
  id: string;
  label?: string;
  error?: string;
  /** Receives a size refusal as soon as a file is picked, and "" when it clears. */
  onError?: (message: string) => void;
  batch?: boolean;
  /** Offers the Single/Batch choice; without it the field always takes one manuscript. */
  onBatchChange?: (batch: boolean) => void;
  /** Puts the PDF/link choice on one line with the label, for compact panels such as a folder. */
  inline?: boolean;
}) {
  const [source, setSource] = useState<"file" | "link">("file");

  function choose(next: "file" | "link") {
    setSource(next);
    onError?.("");
  }

  function chooseBatch(next: boolean) {
    onBatchChange?.(next);
    onError?.("");
  }

  // A batch's guidance sits in a tooltip: the field is already busy with its choices.
  const batchHint = source === "file"
    ? `Select PDFs up to ${MAX_PDF_LABEL} each. Each report becomes a test in the folder.`
    : `One direct link per line, each to a publicly accessible PDF of up to ${MAX_PDF_LABEL}. Each becomes its own test with its own link.`;
  const labelRow = (
    <span className="field-label-row">
      <label htmlFor={id}>{batch ? `${label}s` : label}</label>
      {batch && <FieldHint text={batchHint} />}
    </span>
  );
  const sourceChoice = (
    <div className="manuscript-source" role="radiogroup" aria-label="How to provide the PDF">
      <button
        type="button"
        role="radio"
        aria-checked={source === "file"}
        className={source === "file" ? "active" : ""}
        onClick={() => choose("file")}
      >
        {batch ? "Upload PDFs" : "Upload PDF"}
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={source === "link"}
        className={source === "link" ? "active" : ""}
        onClick={() => choose("link")}
      >
        {batch ? "Link to PDFs" : "Link to PDF"}
      </button>
    </div>
  );

  const input = source === "file" ? (
    <input
      // Remounted on a Single/Batch switch, so files picked for one mode are not kept.
      key={batch ? "batch" : "single"}
      className="control file-control"
      id={id}
      name="paper"
      type="file"
      accept="application/pdf,.pdf"
      multiple={batch}
      required
      // Judged the moment a file is picked, so the size is known before the rest of the
      // form is filled in rather than after pressing Generate.
      onChange={(event) => {
        const tooLarge = [...(event.target.files ?? [])].find(
          (picked) => picked.size > MAX_PDF_BYTES,
        );
        onError?.(
          !tooLarge
            ? ""
            : batch
              ? `“${tooLarge.name}”: ${pdfTooLargeMessage(tooLarge.size)}`
              : pdfTooLargeMessage(tooLarge.size),
        );
      }}
    />
  ) : batch ? (
    <textarea
      className="control"
      id={id}
      name="paperUrls"
      rows={inline ? 3 : 5}
      placeholder={"https://arxiv.org/pdf/2609.20481\nhttps://example.org/another-paper.pdf"}
      required
    />
  ) : (
    <input
      className="control"
      id={id}
      name="paperUrl"
      type="url"
      inputMode="url"
      placeholder="https://arxiv.org/pdf/2609.20481"
      required
    />
  );
  const singleHint = batch ? null : source === "file" ? (
    <small>PDF only, up to {MAX_PDF_LABEL}.</small>
  ) : (
    <small>
      A direct link to a publicly accessible PDF, up to {MAX_PDF_LABEL}. It is downloaded
      and checked when you submit.
    </small>
  );
  const errorLine = error && (
    <p className="error" role="alert">
      {error}
    </p>
  );

  if (inline) {
    return (
      <div className="field full">
        <div className="manuscript-inline">
          {labelRow}
          {sourceChoice}
        </div>
        {input}
        {singleHint}
        {errorLine}
      </div>
    );
  }

  return (
    <div className="field full">
      <div className="manuscript-heading">
        {labelRow}
        <div className="manuscript-options">
        {onBatchChange && (
          <div className="manuscript-source" role="radiogroup" aria-label="How many manuscripts">
            <button
              type="button"
              role="radio"
              aria-checked={!batch}
              className={!batch ? "active" : ""}
              onClick={() => chooseBatch(false)}
            >
              Single
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={batch}
              className={batch ? "active" : ""}
              onClick={() => chooseBatch(true)}
            >
              Batch
            </button>
          </div>
        )}
        {sourceChoice}
        </div>
      </div>
      {input}
      {singleHint}
      {errorLine}
    </div>
  );
}
