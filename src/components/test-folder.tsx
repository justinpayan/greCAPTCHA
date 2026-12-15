"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { AttemptImport, AttemptJsonExport, AttemptPdfExport } from "@/components/attempt-transfer";
import { CodebaseField } from "@/components/codebase-field";
import { DropdownMenu } from "@/components/dropdown-menu";
import { ManuscriptField } from "@/components/manuscript-field";
import { readBatchManuscripts, setBatchMaterial, type BatchManuscript } from "@/lib/batch-manuscripts";
import { downloadAttachment } from "@/lib/download-attachment";
import { downloadQuestionPdfs } from "@/lib/download-question-pdfs";
import { errorFromPayload } from "@/lib/openrouter-errors";
import type { CreatedTestEntry, QuestionSetOverview } from "@/lib/quiz";
import type { FolderActivity } from "@/lib/test-folders";
import { MAX_PDF_BYTES, MAX_PDF_LABEL } from "@/lib/uploads";
import { userFacingMessage } from "@/lib/user-facing-error";

async function folderRequest(url: string, init?: RequestInit) {
  const response = await fetch(url, init);
  const data = await response.json();
  if (!response.ok) throw errorFromPayload(data, "Unable to update the test folder.");
  return data;
}

function postJson(url: string, body: object) {
  return folderRequest(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}

type FolderProps = {
  test: CreatedTestEntry;
  selected: boolean;
  onSelect: () => void;
  expanded: boolean;
  onExpand: () => void;
  onRefresh: () => Promise<void>;
  onOpenSet: (id: string) => void;
  onOpenAttempt: (id: string) => void;
  onResetAttempt: (attempt: CreatedTestEntry["attempts"][number]) => void;
  resettingId: string;
  onDeleteAttempt: (attempt: CreatedTestEntry["attempts"][number]) => void;
  onDeleteChild: (child: CreatedTestEntry) => void;
  onShareReport: (id: string) => Promise<string>;
};

export function TestFolder({
  test, selected, onSelect, expanded, onExpand, onRefresh,
  onOpenSet, onOpenAttempt, onResetAttempt, resettingId, onDeleteAttempt, onDeleteChild, onShareReport,
}: FolderProps) {
  const url = `/api/test-folders/${encodeURIComponent(test.id)}`;
  const [activity, setActivity] = useState<FolderActivity | null>(null);
  const [answerReview, setAnswerReview] = useState<{ overview: QuestionSetOverview; jobId: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [materialInputVersion, setMaterialInputVersion] = useState(0);
  const fingerprint = useRef("");
  const fileUploadKeys = useRef(new WeakMap<File, string>());
  const linkUploadKeys = useRef(new Map<string, string>());
  const children = test.children ?? [];
  const code = test.materialKind === "code";
  const materialLabel = code ? "codebases" : "reports";
  const latest = useCallback(async () => {
    const data = await folderRequest(url) as FolderActivity;
    const next = data.jobs.map((job) => `${job.id}:${job.status}:${Boolean(job.review)}`).join("|");
    if (next !== fingerprint.current) {
      fingerprint.current = next;
      void onRefresh();
    }
    setActivity(data);
    return data;
  }, [url, onRefresh]);

  useEffect(() => {
    if (!expanded) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        await latest();
      } catch (caught) {
        if (active) setError(userFacingMessage(caught, "Unable to check folder progress."));
      } finally {
        if (active) timer = setTimeout(() => void poll(), 2500);
      }
    }
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [expanded, latest]);

  async function perform(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await work();
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to update the test folder."));
    } finally {
      setBusy(false);
    }
  }

  async function upload(event: FormEvent<HTMLFormElement>, scans: boolean) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    await perform(async () => {
      const items: BatchManuscript[] = scans
        ? data.getAll("scans").flatMap((file) => file instanceof File && file.size
          ? [{ kind: "file" as const, file, label: file.name }] : [])
        : readBatchManuscripts(data);
      const label = scans ? "scans" : materialLabel;
      const problems: string[] = [];
      const pending: BatchManuscript[] = [];
      for (const [index, item] of items.entries()) {
        setStatus(`Adding ${label} ${index + 1} of ${items.length}…`);
        try {
          const body = new FormData();
          if (scans && item.kind === "file") {
            if (item.file.size > MAX_PDF_BYTES) throw new Error(`PDFs must be ${MAX_PDF_LABEL} or smaller.`);
            body.set("file", item.file);
          } else {
            setBatchMaterial(body, item, data.get("repoToken"));
            body.set("folderId", test.id);
            let key: string;
            if ("file" in item) {
              key = fileUploadKeys.current.get(item.file) ?? crypto.randomUUID();
              fileUploadKeys.current.set(item.file, key);
            } else {
              key = linkUploadKeys.current.get(item.url) ?? crypto.randomUUID();
              linkUploadKeys.current.set(item.url, key);
            }
            body.set("inputKey", key);
          }
          await folderRequest(scans ? url : "/api/question-sets", { method: "POST", body });
          if (!scans) {
            if ("file" in item) fileUploadKeys.current.delete(item.file);
            else linkUploadKeys.current.delete(item.url);
          }
        } catch (caught) {
          pending.push(item);
          problems.push(`${item.label}: ${userFacingMessage(caught, "Upload failed.")}`);
        }
      }
      if (!pending.length) {
        form.reset();
        if (!scans) setMaterialInputVersion((value) => value + 1);
      } else {
        const field = form.elements.namedItem(scans ? "scans" : code ? "codebase" : "paper");
        if (field instanceof HTMLInputElement) {
          const transfer = new DataTransfer();
          for (const item of pending) if ("file" in item) transfer.items.add(item.file);
          field.files = transfer.files;
        } else {
          const links = form.elements.namedItem(code ? "repoUrls" : "paperUrls");
          if (links instanceof HTMLTextAreaElement) links.value = pending.flatMap((item) => "url" in item ? [item.url] : []).join("\n");
        }
      }
      setStatus(`${items.length - pending.length} of ${items.length} ${label} accepted.`);
      setError(problems.join("\n"));
      await latest();
    });
  }

  const afterReview = useCallback(() => {
    setAnswerReview(null);
    void latest().catch(() => undefined);
  }, [latest]);
  const jobRows = activity?.jobs ?? [];
  const activeJobs = jobRows.filter((job) => job.status === "queued" || job.status === "running");
  const needsAttention = jobRows.filter((job) => job.status === "failed" || job.review);
  const attemptGroups = new Map<string, CreatedTestEntry["attempts"]>();
  for (const attempt of test.attempts) {
    const group = attemptGroups.get(attempt.questionSetId) ?? [];
    group.push(attempt);
    attemptGroups.set(attempt.questionSetId, group);
  }
  const workingOnGrades = activeJobs.some(({ type }) => type === "grading" || type === "folder_rubric");
  const hasSubmitted = test.attempts.some(({ status }) => status === "submitted");
  const hasGraded = test.attempts.some(({ status }) => status === "graded");

  return (
    <article className="created-test test-folder">
      <div className="catalog-row created-test-parent">
        <input className="test-select" type="checkbox" aria-label={`Select ${test.name}`}
          checked={selected} onChange={onSelect} />
        <div className="catalog-main">
          <strong>{test.name}<span className="folder-tag">Folder</span></strong>
          <span className="catalog-meta">{children.length} {materialLabel} · {test.attempts.length} attempts</span>
        </div>
        <div className="catalog-actions">
          <button className="secondary" type="button" aria-expanded={expanded} onClick={onExpand}>
            {expanded ? "Close folder" : "Open folder"}
          </button>
          <DropdownMenu
            label="Download"
            disabled={busy || (!children.length && !hasGraded)}
            items={[
              {
                label: "Question PDFs",
                disabled: !children.length,
                title: "Every test in the folder, as a ZIP of question PDFs.",
                onSelect: () => void perform(
                  () => downloadQuestionPdfs({ format: "zip", ids: children.map(({ id }) => id) }),
                ),
              },
              {
                label: "Grade report PDFs",
                disabled: !hasGraded,
                title: hasGraded ? "Every graded attempt, as a ZIP of report PDFs." : "No attempt is graded yet.",
                onSelect: () => void perform(async () => {
                  const response = await fetch(`${url}/grade-reports`);
                  if (!response.ok) throw errorFromPayload(await response.json(), "Unable to download the grade report PDFs.");
                  await downloadAttachment(response, "The grade report download did not include a filename.");
                }),
              },
            ]}
          />
          <button className="secondary danger" type="button" disabled={busy} onClick={() => {
            if (!window.confirm(`Delete “${test.name}” and all its tests, attempts, and pending uploads?`)) return;
            void perform(async () => { await folderRequest(url, { method: "DELETE" }); await onRefresh(); });
          }}>Delete folder</button>
        </div>
      </div>
      {status && <p className="hint" role="status">{status}</p>}
      {error && <p className="error" role="alert" style={{ whiteSpace: "pre-line" }}>{error}</p>}
      {expanded && (
        <div className="created-test-panel">
          <section className="folder-uploads" aria-label="Add to this folder">
            <h3 className="folder-section-heading">Add to this folder</h3>
            <div className="form-grid">
              <form className="folder-upload-form" onSubmit={(event) => void upload(event, false)}>
                <fieldset disabled={busy}>
                  {code
                    ? <CodebaseField key={materialInputVersion} id={`${test.id}-codebases`} batch />
                    : <ManuscriptField key={materialInputVersion} id={`${test.id}-reports`} label="Report PDF" batch inline />}
                  <button className="secondary" type="submit">Add {materialLabel}</button>
                </fieldset>
              </form>
              <form className="folder-upload-form" onSubmit={(event) => void upload(event, true)}>
                <fieldset disabled={busy}>
                  <div className="field full">
                    <label htmlFor={`${test.id}-scans`}>Completed scans</label>
                    <input className="control file-control" id={`${test.id}-scans`} name="scans" type="file"
                      accept="application/pdf,.pdf" multiple required />
                  </div>
                  <button className="secondary" type="submit">Import scans</button>
                </fieldset>
              </form>
            </div>
          </section>
          {activity && (
            <div className="catalog-actions">
              {activity.hasRubrics && (
                <Link className="secondary button-link" href={`/test-folders/${encodeURIComponent(test.id)}/rubric`}
                  aria-disabled={busy} onClick={(event) => { if (busy) event.preventDefault(); }}>
                  Edit rubric
                </Link>
              )}
              {[false, true].map((regrade) => (
                <button className="secondary" type="button" key={String(regrade)}
                  disabled={busy || workingOnGrades || (regrade ? !hasGraded : !hasSubmitted)}
                  onClick={() => void perform(async () => {
                    const result = await postJson(url, { action: "grade", version: activity.rubricVersion, regrade });
                    setStatus(`${result.count} attempts submitted for grading.`);
                    await latest();
                  })}>
                  {regrade ? "Regrade folder" : "Grade ungraded attempts"}
                </button>
              ))}
            </div>
          )}
          {activeJobs.length > 0 && (
            <details>
              <summary>{activeJobs.length} jobs queued or running</summary>
              <ul>
                {activeJobs.map((job) => (
                  <li key={job.id}>
                    {job.name} · {job.type === "folder_rubric" ? "Rubric" : job.type === "grading" ? "Grade"
                      : job.type === "attempt_ocr" ? "Scan" : code ? "Codebase" : "Report"} · {job.status}
                    {job.progressCurrent > 0 && ` (${job.progressCurrent} of ${job.progressTotal})`}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {needsAttention.length > 0 && (
            <section>
              <h3>Needs attention</h3>
              {needsAttention.map((job) => (
                <div className="catalog-row" key={job.id}>
                  <div className="catalog-main">
                    <strong>{job.name}</strong>
                    <span className="catalog-meta">{job.error || job.review}</span>
                  </div>
                  <div className="catalog-actions">
                    {job.status === "failed" && (
                      <button type="button" className="secondary" disabled={busy} onClick={() => void perform(async () => {
                        await postJson(`/api/jobs/${encodeURIComponent(job.id)}/retry`, {});
                        await latest();
                      })}>Retry</button>
                    )}
                    {job.review && !job.matchReview && job.questionSetId && (
                      <button type="button" className="secondary" disabled={busy} onClick={() => void perform(async () => {
                        const { overview } = await folderRequest(`/api/question-sets/${encodeURIComponent(job.questionSetId!)}`);
                        setAnswerReview({ overview, jobId: job.id });
                      })}>Review answers</button>
                    )}
                    {job.type === "attempt_ocr" && (
                      <>
                        <form onSubmit={(event) => {
                          event.preventDefault();
                          const questionSetId = new FormData(event.currentTarget).get("target");
                          void perform(async () => {
                            await postJson(url, { action: "match", jobId: job.id, questionSetId });
                            await latest();
                          });
                        }}>
                          <select className="control" name="target" aria-label={`Match ${job.name} to a test`} required defaultValue="">
                            <option value="">Choose test</option>
                            {children.map((child) => <option key={child.id} value={child.id}>{child.name}</option>)}
                          </select>
                          <button className="secondary" type="submit" disabled={busy || !children.length}>Match scan</button>
                        </form>
                        <button type="button" className="secondary" disabled={busy} onClick={() => {
                          if (!window.confirm(`Discard ${job.name} from scan review?`)) return;
                          void perform(async () => { await postJson(url, { action: "discardScan", jobId: job.id }); await latest(); });
                        }}>Discard scan</button>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </section>
          )}
          {answerReview && (
            <AttemptImport key={answerReview.jobId} overview={answerReview.overview}
              initialJobId={answerReview.jobId} onImported={afterReview} />
          )}
          {children.length > 0 && <h3 className="folder-section-heading folder-items-heading">Tests in this folder</h3>}
          {children.map((child) => (
            <details key={child.id} className="created-test folder-item">
              <summary>
                <span className="folder-item-title">{child.name} · {attemptGroups.get(child.id)?.length ?? 0} attempts</span>
                {/* In the title row, but a click on a button must not also open or close the item. */}
                <div className="catalog-actions" onClick={(event) => event.preventDefault()}>
                <button className="secondary" type="button" onClick={() => onOpenSet(child.id)}>Overview</button>
                <button className="secondary" type="button" disabled={busy} onClick={() => void perform(async () => {
                  const link = await onShareReport(child.id);
                  await navigator.clipboard.writeText(link);
                  setStatus("Invitation link copied.");
                })}>Copy invitation</button>
                <button className="secondary danger" type="button" disabled={busy} onClick={() => onDeleteChild({
                  ...test, id: child.id, name: child.name, children: undefined, attempts: attemptGroups.get(child.id) ?? [],
                })}>Delete test</button>
                </div>
              </summary>
              {(attemptGroups.get(child.id) ?? []).length > 0 ? (
                <table className="attempt-sheet">
                  <thead>
                    <tr>
                      <th scope="col">Taker</th>
                      <th scope="col">Status</th>
                      <th scope="col">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(attemptGroups.get(child.id) ?? []).map((attempt) => (
                      <tr key={attempt.id}>
                        <td>{attempt.takerUsername || (attempt.imported ? "Imported attempt" : "Creator attempt")}</td>
                        <td>
                          {attempt.status === "graded" ? `Graded · ${attempt.score ?? "—"}%`
                            : attempt.status === "submitted" ? "Awaiting evaluation" : "In progress"}
                        </td>
                        <td className="attempt-sheet-actions">
                          <button className="link-action" type="button" onClick={() => onOpenAttempt(attempt.id)}>
                            {attempt.status === "graded" ? "View report" : "Open attempt"}
                          </button>
                          <AttemptJsonExport attemptId={attempt.id} className="link-action" />
                          <AttemptPdfExport attemptId={attempt.id} graded={attempt.status === "graded"} className="link-action" />
                          {!attempt.imported && (
                            <button className="link-action" type="button" disabled={resettingId === attempt.id}
                              onClick={() => onResetAttempt(attempt)}>{resettingId === attempt.id ? "Resetting…" : "Reset"}</button>
                          )}
                          <button type="button" className="link-action danger" onClick={() => onDeleteAttempt(attempt)}>Delete</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="hint attempt-sheet-empty">No attempts yet.</p>
              )}
            </details>
          ))}
        </div>
      )}
    </article>
  );
}
