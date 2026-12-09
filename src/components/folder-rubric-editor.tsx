"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { FamilyRubricFields, QuestionPromptField, type RubricFamily } from "@/components/family-rubric-fields";
import { errorFromPayload } from "@/lib/openrouter-errors";
import { userFacingMessage } from "@/lib/user-facing-error";

export function FolderRubricEditor({ id, name, version, families, backHref }: {
  id: string;
  name: string;
  version: number;
  families: RubricFamily[];
  backHref: string;
}) {
  const router = useRouter();
  const [blocks, setBlocks] = useState(families);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(`/api/test-folders/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "saveRubrics", version,
          edits: blocks.map(({ id, modelWrittenRubric, fixedRubric, rubricPrompt }) => ({
            id, modelWrittenRubric, fixedRubric, rubricPrompt,
          })),
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw errorFromPayload(payload, "Unable to save the folder rubrics.");
      router.replace(backHref);
    } catch (caught) {
      setError(userFacingMessage(caught, "Unable to save the folder rubrics."));
      setSaving(false);
    }
  }

  return (
    <main className="app-shell dashboard-shell">
      <div className="brand"><span className="brand-mark">G</span> greCAPTCHA</div>
      <form className="card form-card folder-rubric-editor" onSubmit={save}>
        <h1>Edit rubric</h1>
        <p>{name}</p>
        {!blocks.length && <p>This folder has no free-response rubrics.</p>}
        <fieldset className="folder-rubric-fields" disabled={saving}>
          <div className="question-blocks">
            {blocks.map((block) => (
              <article className={`question-config type-${block.type}`} key={block.id}>
                <header>
                  <div>
                    <div className="card-title-row">
                      <span className={`type-chip type-${block.type}`}>
                        {block.type === "fixed_free_response" ? "Fixed free response" : "Free response"}
                      </span>
                      {block.warmup && <span className="pill">Warm-up</span>}
                    </div>
                    <h3>{block.name.trim() || "Free response"}</h3>
                  </div>
                </header>
                <div className="config-grid">
                  <QuestionPromptField block={block} />
                  <FamilyRubricFields block={block} editingFolder onChange={(patch) => setBlocks((current) =>
                    current.map((family) => family.id === block.id ? { ...family, ...patch } : family))} />
                </div>
              </article>
            ))}
          </div>
        </fieldset>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="set-save-row">
          <Link href={backHref} className="secondary button-link">Cancel</Link>
          {blocks.length > 0 && (
            <button className="primary" type="submit" disabled={saving}>
              {saving ? "Saving…" : "Save rubrics"}
            </button>
          )}
        </div>
      </form>
    </main>
  );
}
