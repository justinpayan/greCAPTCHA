import "server-only";

import { isDeepStrictEqual } from "node:util";

import { compileFixedRubric, fixedLevelPoints, fixedRubricSchema, withoutGeneratedFixedRubricAdditions, type QuestionRubricSettings, type StoredFreeResponseQuestion } from "@/lib/quiz";
import { manualTableFromRubric } from "@/lib/rubric-editing";

type RubricCard = { id: string; fixedRubric?: unknown; rubricPrompt?: unknown };

export function rubricCards(configJson: string): Map<string, RubricCard> {
  let value: unknown;
  try {
    value = JSON.parse(configJson);
  } catch {
    return new Map();
  }
  if (!Array.isArray(value)) return new Map();
  return new Map(value.filter((card): card is RubricCard =>
    (card?.type === "free_response" || card?.type === "fixed_free_response") && typeof card.id === "string",
  ).map((card) => [card.id, card]));
}

export function questionRubricSettings(question: StoredFreeResponseQuestion, card?: RubricCard): QuestionRubricSettings {
  if (question.rubricSettings) return question.rubricSettings;
  const rubric = withoutGeneratedFixedRubricAdditions(question.rubric);
  const instructions = typeof card?.rubricPrompt === "string" ? card.rubricPrompt : "";
  const originalTable = fixedRubricSchema.safeParse(card?.fixedRubric).data;
  if (!rubric.fixed) return { mode: "model", model: rubric, manual: originalTable, instructions };
  const storedRules = {
    ...rubric,
    criteria: rubric.criteria.map((criterion) => ({
      ...criterion,
      allowedPoints: [...(criterion.allowedPoints?.length ? criterion.allowedPoints : fixedLevelPoints(criterion.points))].sort((a, b) => a - b),
    })),
  };
  if (originalTable && isDeepStrictEqual(compileFixedRubric(originalTable), storedRules)) {
    return { mode: "manual", manual: originalTable, instructions };
  }
  return { mode: "manual", manual: manualTableFromRubric(rubric), instructions, manualNeedsReview: true };
}
