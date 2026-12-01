"use client";

import { useRef, useState } from "react";

import { downloadAttachment } from "@/lib/download-attachment";
import type { StudyTemplateSummary } from "@/lib/quiz";
import { userFacingMessage } from "@/lib/user-facing-error";

type ImportRetry = { document: unknown; name: string };

export function TemplateTransfer({
  selectedTemplateId,
  onImported,
}: {
  selectedTemplateId: string;
  onImported: (template: StudyTemplateSummary) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<"import" | "export" | null>(null);
  const [retry, setRetry] = useState<ImportRetry | null>(null);
  const [error, setError] = useState("");

  async function exportTemplate() {
    if (!selectedTemplateId) return;
    setBusy("export");
    setError("");
    try {
      const response = await fetch(`/api/templates/${encodeURIComponent(selectedTemplateId)}/export`);
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(payload?.error ?? "Unable to export the template.");
      }
      await downloadAttachment(response, "Unable to export the template.");
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to export the template."));
    } finally {
      setBusy(null);
    }
  }

  async function importTemplate(source: File | ImportRetry) {
    setBusy("import");
    setError("");
    try {
      let request;
      if (source instanceof File) {
        setRetry(null);
        const text = await source.text();
        try {
          request = { document: JSON.parse(text) as unknown };
        } catch {
          throw new Error("This file is not valid JSON. Check the file and try again.");
        }
      } else {
        request = source;
      }

      const response = await fetch("/api/templates/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });
      const payload = await response.json();
      if (response.status === 409 && typeof payload.name === "string") {
        setRetry({ document: request.document, name: payload.name });
      }
      if (!response.ok) throw new Error(payload.error ?? "Unable to import the template.");
      setRetry(null);
      onImported(payload.template as StudyTemplateSummary);
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to import the template."));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="template-transfer">
      <div className="template-buttons">
        <button
          className="secondary"
          type="button"
          disabled={!selectedTemplateId || busy !== null}
          onClick={() => void exportTemplate()}
        >
          {busy === "export" ? "Exporting…" : "Export selected template"}
        </button>
        <input
          ref={input}
          type="file"
          accept=".json,application/json"
          aria-label="Template JSON file"
          hidden
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void importTemplate(file);
          }}
        />
        <button
          className="secondary"
          type="button"
          disabled={busy !== null}
          onClick={() => input.current?.click()}
        >
          {busy === "import" ? "Importing…" : "Import JSON"}
        </button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {retry && (
        <form
          className="field"
          onSubmit={(event) => {
            event.preventDefault();
            if (busy === null && retry.name.trim()) void importTemplate(retry);
          }}
        >
          <label htmlFor="templateImportName">Save imported template as</label>
          <input
            className="control"
            id="templateImportName"
            value={retry.name}
            onChange={(event) => setRetry({ ...retry, name: event.target.value })}
            maxLength={120}
            autoFocus
            required
          />
          <div className="template-buttons">
            <button type="submit" className="secondary" disabled={busy !== null || !retry.name.trim()}>
              Save imported template
            </button>
            <button
              type="button"
              className="secondary"
              disabled={busy !== null}
              onClick={() => {
                setError("");
                setRetry(null);
              }}
            >
              Cancel import
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
