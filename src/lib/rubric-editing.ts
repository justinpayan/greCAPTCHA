import { type FixedRubric, type Rubric } from "@/lib/quiz";

export function manualTableFromRubric(rubric: Rubric): FixedRubric {
  return {
    summary: rubric.summary,
    gradingNote: rubric.gradingNote ?? "",
    levels: [
      { label: "Full", percent: 100 },
      { label: "Half", percent: 50 },
      { label: "None", percent: 0 },
    ],
    criteria: rubric.criteria.map(({ criterion, points, guidance }) => ({
      criterion, points, description: guidance, descriptions: ["", "", ""],
    })),
  };
}
