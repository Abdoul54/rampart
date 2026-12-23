import type { Metadata } from "next";
import { CopyButton } from "@rampart/ui/components/copy-button";
import Link from "next/link";
import { AuthHeading } from "@/components/auth/auth-heading";

export const metadata: Metadata = { title: "Reset a password" };

function Command({ children }: { children: string }) {
  return (
    <div className="flex items-start gap-1 rounded-md border border-border bg-panel py-1 pr-1 pl-3">
      <pre className="min-w-0 flex-1 py-1.5 font-mono text-xs break-words whitespace-pre-wrap text-foreground touch:py-3">{children}</pre>
      <CopyButton text={children} label="Copy" aria-label={`Copy: ${children}`} size="xs" />
    </div>
  );
}

export default function ResetPasswordHelpPage() {
  return (
    <>
      <AuthHeading
        title="Reset a password"
        description="Rampart doesn't send email. Ask an admin for a password reset link: they create one from your user page."
      />
      <div className="flex flex-col gap-3 text-sm text-muted-foreground">
        <p>
          If no admin can log in, someone with shell access to the server resets the password there.
          With Docker, in the folder that has Rampart&apos;s <code className="font-mono text-xs text-foreground">compose.yml</code>:
        </p>
        <Command>docker compose exec -it rampart node dist/reset-password.mjs you@example.com</Command>
        <p>From a source checkout:</p>
        <Command>pnpm --filter api reset-password you@example.com</Command>
        <p>
          It asks for the new password twice (at least 12 characters), signs that user out
          everywhere, and records the reset in the audit log.
        </p>
        <p>
          Lost the authenticator app as well? Add <code className="font-mono text-xs text-foreground">--reset-2fa</code>.
          To remove two-factor authentication only and keep the password, add{" "}
          <code className="font-mono text-xs text-foreground">--reset-2fa --keep-password</code>.
        </p>
      </div>
      <Link href="/login" className="text-sm text-foreground underline-offset-4 hover:underline">
        Back to log in
      </Link>
    </>
  );
}
