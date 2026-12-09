import { notFound } from "next/navigation";

import { PrintableQuestionSet } from "@/components/printable-question-set";
import { getQuestionSetOverview } from "@/lib/catalog";
import { parseBundle } from "@/lib/code-bundle";
import { readManuscript } from "@/lib/manuscripts";
import { preparePrintCode } from "@/lib/print-code-excerpts";
import { requireTestAdministrator } from "@/lib/session";

export const metadata = { title: "Question set" };

export default async function QuestionSetPrintPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ key?: string | string[] }>;
}) {
  const [{ id }, { key }] = await Promise.all([params, searchParams]);
  const user = await requireTestAdministrator().catch(() => notFound());
  const overview = await getQuestionSetOverview(id, user.id).catch((error: unknown) => {
    if (error instanceof Error && error.message === "Question set not found.") notFound();
    throw error;
  });
  if (overview.items.length === 0) notFound();

  const withKey = key === "1";
  let code;
  if (overview.materialKind === "code" && !withKey) {
    let bundle;
    try {
      bundle = parseBundle(readManuscript(overview.id, "code"));
    } catch {
      // Older sets may no longer have a readable upload. The paper still prints.
    }
    code = preparePrintCode(overview.items.map((item) => item.question), bundle);
  }
  return <PrintableQuestionSet overview={overview} withKey={withKey} code={code} />;
}
