import { Logo } from "@/components/brand/logo";

export default function AuthLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <main className="flex min-h-dvh flex-col items-center px-6 pt-[18vh] pb-12">
      <div className="flex w-full max-w-[340px] flex-col gap-8">
        <Logo />
        {children}
      </div>
    </main>
  );
}
