import "server-only";

import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { testFolders } from "@/db/schema";
import type { GenerationJobPayload } from "@/lib/generation";

export type FolderSetup = Omit<GenerationJobPayload, "questionSetId" | "fileName" | "filePath" | "setName"> & {
  rubricVersions?: Record<string, number>;
};

export type FolderActivity = {
  rubricVersion: number;
  hasRubrics: boolean;
  jobs: {
    id: string;
    type: string;
    status: string;
    name: string;
    progressCurrent: number;
    progressTotal: number;
    questionSetId?: string;
    error?: string | null;
    review?: string;
    matchReview?: boolean;
  }[];
};

export function ownedTestFolder(id: string, ownerUserId: string) {
  const folder = db.select().from(testFolders).where(and(
    eq(testFolders.id, id), eq(testFolders.ownerUserId, ownerUserId),
  )).get();
  if (!folder) throw new Error("Test folder not found.");
  return { ...folder, setup: JSON.parse(folder.setupJson) as FolderSetup };
}
