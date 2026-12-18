import Link from "next/link";
import { Brand } from "@/components/brand";

export function SebExitScreen() {
  return (
    <main className="app-shell seb-launch-page">
      <Brand href="/" />
      <header className="seb-launch-heading">
        <p className="eyebrow">Assessment complete</p>
        <h1>Leave Zoom on both devices now</h1>
        <p>Leave the Zoom meeting on your exam laptop and your phone so your test administrator can end the meeting and access the cloud recording.</p>
      </header>
      <div className="seb-launch-actions">
        <Link className="primary button-link" href="/?tab=taken">Back to assessments</Link>
      </div>
    </main>
  );
}
