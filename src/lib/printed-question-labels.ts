import type { StoredFillQuestion } from "@/lib/quiz";

export function printChoiceLabel(index: number) {
  return index < 0 ? "?" : "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[index] ?? String(index + 1);
}

/** Blank numbers in the order they appear in the printed question. */
export function printBlankNumbers(question: StoredFillQuestion) {
  const numbers = new Map<string, number>();
  for (const segment of question.segments) {
    if (segment.type === "blank" && !numbers.has(segment.blankId)) {
      numbers.set(segment.blankId, numbers.size + 1);
    }
  }
  return numbers;
}
