import { hasFactor } from "@/lib/account-security";
import { LandingPage } from "@/components/landing-page";
import { ResearchCaptcha } from "@/components/research-captcha";
import { getStartedHidden } from "@/lib/preferences";
import { currentUser, currentAccount } from "@/lib/session";
import { redirect } from "next/navigation";

// Signed-in researchers land on their dashboard; everyone else sees the project page.
export default async function Home({ searchParams }: {
  searchParams: Promise<{ tab?: string | string[]; folder?: string | string[] }>;
}) {
  const account = await currentAccount();
  if (account && !account.verifiedEmail) redirect("/account/email");
  const user = await currentUser();
  if (!user) return <LandingPage />;
  const { tab, folder } = await searchParams;
  // Read here, before render, so a hidden guide never flashes on screen while the page loads.
  return (
    <ResearchCaptcha
      username={user.username}
      canAdministerTests={Boolean(user.mfaVerified && hasFactor(user))}
      mfaEnrolled={Boolean(hasFactor(user))}
      initialMode={tab === "taken" ? "mine" : tab === "created" ? "resume" : "default"}
      initialOpenFolder={tab === "created" && typeof folder === "string" ? folder : undefined}
      initialGetStartedHidden={await getStartedHidden(user.id)}
    />
  );
}
