import { redirect } from "next/navigation";
import { getSession } from "@/lib/security/auth";
import SignInForm from "@/components/SignInForm";

/** /signin (docs/api.md §1): RSC shell + the one client form. */
export const dynamic = "force-dynamic";

export default async function SignInPage() {
  const session = await getSession();
  if (session) redirect("/dashboard");
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-6 py-16">
      <h1 className="mb-2 text-2xl font-semibold">Sign in to DocuDrift</h1>
      <p className="mb-8 text-sm text-zinc-400">
        Your GitHub token lets DocuDrift fetch your repo tarball and open doc-fix PRs. Nothing else.
      </p>
      <SignInForm />
    </main>
  );
}
