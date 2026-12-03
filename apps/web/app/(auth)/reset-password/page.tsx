import type { Metadata } from "next";
import { LinkAcceptForm } from "@/components/auth/link-accept-form";

export const metadata: Metadata = { title: "Choose a new password", referrer: "no-referrer" };

export default function ResetPasswordPage() {
  return <LinkAcceptForm kind="password_reset" />;
}
