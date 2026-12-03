import type { UserDetail } from "@bulkhead/shared";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { UserDetailView } from "@/components/users/user-detail";
import { getUser } from "@/lib/session";

export async function generateMetadata({ params }: { params: Promise<{ userId: string }> }): Promise<Metadata> {
  const user = await getUser((await params).userId);
  return { title: user ? user.name : "User" };
}

export default async function UserPage({ params }: { params: Promise<{ userId: string }> }) {
  const user = await getUser((await params).userId);
  if (!user) notFound();
  return <UserDetailView initial={user as UserDetail} />;
}
