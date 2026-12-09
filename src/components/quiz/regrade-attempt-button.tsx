"use client";

import { useEffect, useRef, useState } from "react";

import { errorFromPayload } from "@/lib/openrouter-errors";
import type { AssessmentResult } from "@/lib/quiz";
import { userFacingMessage } from "@/lib/user-facing-error";

export function RegradeAttemptButton({
  attemptId,
  onResult,
}: {
  attemptId: string;
  onResult: (result: AssessmentResult) => void;
}) {
  const [jobId, setJobId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const activeRequest = useRef<AbortController | null>(null);
  useEffect(() => () => activeRequest.current?.abort(), []);

  async function regrade() {
    if (activeRequest.current) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    const { signal } = controller;
    setBusy(true);
    setStatus("");
    setError("");
    try {
      let id = jobId;
      if (!id) {
        const response = await fetch(`/api/attempts/${encodeURIComponent(attemptId)}/regrade`, {
          method: "POST",
          signal,
        });
        const payload = await response.json();
        if (!response.ok) throw errorFromPayload(payload, "Unable to start regrading.");
        id = payload.jobId as string;
        setJobId(id);
      }
      while (!signal.aborted) {
        const response = await fetch(`/api/jobs/${encodeURIComponent(id)}`, { cache: "no-store", signal });
        const payload = await response.json();
        if (response.status === 404) setJobId(undefined);
        if (!response.ok) throw errorFromPayload(payload, "Unable to check regrading.");
        const { job } = payload;
        if (job.status === "failed") {
          setJobId(undefined);
          throw errorFromPayload(job, "Regrading failed.");
        }
        if (job.status === "completed") {
          setJobId(undefined);
          onResult(job.result as AssessmentResult);
          setStatus("Report updated.");
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 1_000));
      }
    } catch (caught) {
      if (!signal.aborted) setError(userFacingMessage(caught, "Unable to regrade the attempt."));
    } finally {
      activeRequest.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  return (
    <>
      <div className="result-actions">
        <button className="secondary" type="button" disabled={busy} onClick={() => void regrade()}>
          {busy ? "Regrading…" : jobId ? "Check regrade progress" : "Regrade"}
        </button>
      </div>
      {status && <p role="status">{status}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </>
  );
}
