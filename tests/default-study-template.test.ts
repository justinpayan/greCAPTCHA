import { describe, expect, it } from "vitest";

import {
  createDefaultStudyTemplate,
  DEFAULT_GRADING_INSTRUCTIONS,
} from "@/lib/default-study-template";

describe("default study template", () => {
  it("starts new Basic and Advanced configurations with a 30-minute limit", () => {
    expect(createDefaultStudyTemplate("test/model").overallTimeLimitSeconds).toBe(30 * 60);
  });

  it("includes two questions from each of the three free-response families", () => {
    const blocks = createDefaultStudyTemplate("test/model").blocks;
    expect(blocks.map(({ id, type, count }) => ({ id, type, count }))).toEqual([
      { id: "default-unstated-rationale", type: "free_response", count: 2 },
      { id: "default-background-concept", type: "free_response", count: 2 },
      { id: "default-counterfactual", type: "free_response", count: 2 },
    ]);
  });

  it("starts with the default grading instructions", () => {
    expect(createDefaultStudyTemplate("test/model").gradingInstructions).toBe(
      DEFAULT_GRADING_INSTRUCTIONS,
    );
    expect(DEFAULT_GRADING_INSTRUCTIONS).toMatch(/^- \*\*Content only:\*\*/);
  });
});
