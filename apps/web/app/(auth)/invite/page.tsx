import type { Metadata } from "next";
import { LinkAcceptForm } from "@/components/auth/link-accept-form";

export const metadata: Metadata = { title: "Join Bulkhead", referrer: "no-referrer" };

export default function InvitePage() {
  return <LinkAcceptForm kind="invite" />;
}
