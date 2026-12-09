import { notFound } from "next/navigation";
import { FolderRubricEditor } from "@/components/folder-rubric-editor";
import { isFreeResponseBlock } from "@/lib/quiz";
import { requireTestAdministrator } from "@/lib/session";
import { ownedTestFolder } from "@/lib/test-folders";

export const metadata = { title: "Edit rubric" };

export default async function FolderRubricPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireTestAdministrator().catch(() => notFound());
  const { id } = await params;
  let folder;
  try {
    folder = ownedTestFolder(id, user.id);
  } catch (error) {
    if (error instanceof Error && error.message === "Test folder not found.") notFound();
    throw error;
  }
  return <FolderRubricEditor id={folder.id} name={folder.name} version={folder.rubricVersion}
    families={folder.setup.blocks.filter(isFreeResponseBlock)}
    backHref={`/?tab=created&folder=${encodeURIComponent(folder.id)}`} />;
}
