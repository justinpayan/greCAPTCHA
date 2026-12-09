import "server-only";

import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { folderQuestionRubrics, questionSets } from "@/db/schema";
import { readManuscript } from "@/lib/manuscripts";
import { parseBundle } from "@/lib/code-bundle";
import { generateExistingQuestionRubric, type GenerationMaterial } from "@/lib/openrouter";
import {
  activeFixedRubric, compileFixedRubric, endpointOf, GRADING_SUMMARY_SEPARATOR, isFreeResponseBlock,
  type PdfEngine, type QuestionBlockConfig, type Rubric, type StoredQuestion,
} from "@/lib/quiz";

export type FolderRubricSnapshot = {
  version: number;
  blocks: QuestionBlockConfig[];
  blockVersions?: Record<string, number>;
};

const generating = new Map<string, Promise<Rubric>>();

export async function applyFolderRubrics(
  snapshot: FolderRubricSnapshot,
  set: typeof questionSets.$inferSelect,
  revision: number,
  questions: StoredQuestion[],
  credential: string | (() => Promise<string>),
) {
  if (!snapshot.version) return questions;
  const sourceBlocks = new Map((JSON.parse(set.configJson) as QuestionBlockConfig[]).map((block) => [block.id, block]));
  const blocks = new Map(snapshot.blocks.map((block) => [block.id, block]));
  let material: GenerationMaterial | undefined;
  let key: string | undefined;
  const updated: StoredQuestion[] = [];
  for (const question of questions) {
    const block = blocks.get(question.blockId);
    const rubricVersion = snapshot.blockVersions
      ? Object.hasOwn(snapshot.blockVersions, question.blockId) ? snapshot.blockVersions[question.blockId] : 0
      : snapshot.version;
    if (!rubricVersion || question.type !== "free_response" || !block || !isFreeResponseBlock(block)) {
      updated.push(question);
      continue;
    }
    const fixed = activeFixedRubric(block);
    const original = sourceBlocks.get(block.id);
    if (!fixed && !question.rubric.fixed && original && isFreeResponseBlock(original) &&
        block.rubricPrompt.trim() === (question.rubricSettings?.instructions ?? original.rubricPrompt).trim()) {
      updated.push(question);
      continue;
    }
    const where = and(
      eq(folderQuestionRubrics.questionSetId, set.id), eq(folderQuestionRubrics.questionId, question.id),
      eq(folderQuestionRubrics.revision, revision), eq(folderQuestionRubrics.rubricVersion, rubricVersion),
    );
    const saved = db.select({ rubric: folderQuestionRubrics.rubricJson }).from(folderQuestionRubrics).where(where).get();
    let rubric: Rubric;
    if (saved) {
      rubric = JSON.parse(saved.rubric) as Rubric;
    } else {
      const identity = `${set.id}/${question.id}/${revision}/${rubricVersion}`;
      let pending = generating.get(identity);
      if (!pending) {
        pending = (async () => {
          let next: Rubric;
          if (fixed) {
            next = compileFixedRubric(fixed);
          } else {
            key ??= typeof credential === "function" ? await credential() : credential;
            material ??= set.materialKind === "code"
              ? { kind: "code", bundle: parseBundle(readManuscript(set.id, "code")) }
              : {
                  kind: "pdf", pdfEngine: set.pdfEngine as PdfEngine,
                  file: new File([new Uint8Array(readManuscript(set.id))], set.paperName, { type: "application/pdf" }),
                };
            const separator = question.prompt.lastIndexOf(GRADING_SUMMARY_SEPARATOR);
            next = await generateExistingQuestionRubric({
              apiKey: key, endpoint: endpointOf(set),
              material,
              question: separator < 0 ? question.prompt : question.prompt.slice(0, separator),
              instructions: block.rubricPrompt,
              modelId: set.modelId, contributions: set.contributions,
            });
          }
          db.insert(folderQuestionRubrics).values({
            questionSetId: set.id, questionId: question.id, revision,
            rubricVersion, rubricJson: JSON.stringify(next),
          }).onConflictDoNothing().run();
          const winner = db.select({ rubric: folderQuestionRubrics.rubricJson }).from(folderQuestionRubrics).where(where).get();
          return winner ? JSON.parse(winner.rubric) as Rubric : next;
        })().finally(() => generating.delete(identity));
        generating.set(identity, pending);
      }
      rubric = await pending;
    }
    updated.push({ ...question, rubric });
  }
  return updated;
}
