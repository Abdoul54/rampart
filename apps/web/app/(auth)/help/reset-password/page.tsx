import type { Metadata } from "next";
import Link from "next/link";
import { AuthHeading } from "@/components/auth/auth-heading";

export const metadata: Metadata = { title: "Reset a password" };

function Command({ children }: { children: string }) {
  return (
    <pre className="overflow-x-auto rounded-md border border-border bg-panel px-3 py-2 font-mono text-xs text-foreground">
      {children}
    </pre>
  );
}

export default function ResetPasswordHelpPage() {
  return (
    <>
      <AuthHeading
        title="Reset a password"
        description="Bulkhead doesn't send email. Ask an admin for a password reset link: they create one from your user page."
      />
      <div className="flex flex-col gap-3 text-sm text-muted-foreground">
        <p>
          If no admin can log in, someone with shell access to the server resets the password there.
          From the source checkout:
        </p>
        <Command>pnpm --filter api reset-password you@example.com</Command>
        <p>From a production build:</p>
        <Command>node apps/api/dist/reset-password.mjs you@example.com</Command>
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
