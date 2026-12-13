import { Logo } from "@/components/brand/logo";

/**
 * Log in, setup, invite, reset: one glass pane centred over the light field.
 * From md up it splits: the brand on a lit side, the form on the other, so even
 * the setup form fits a laptop screen without scrolling. On a phone it's the
 * logo above the form.
 */
export default function AuthLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <main className="grid min-h-dvh place-items-center px-3 py-4 md:p-6">
      <div aria-hidden="true" className="light-behind pointer-events-none fixed inset-0 -z-1" />
      <div className="glass-thin glass-rim relative grid w-full max-w-[400px] overflow-hidden rounded-xl md:max-w-[800px] md:grid-cols-[17rem_minmax(0,1fr)]">
        <aside className="relative flex flex-col justify-between gap-6 px-5 pt-6 md:border-r md:border-foreground/[0.06] md:p-8">
          <div aria-hidden="true" className="light-behind pointer-events-none absolute inset-0 hidden md:block" />
          <Logo className="relative" />
          <div className="relative hidden flex-col gap-2 md:flex">
            <p className="text-2xl font-medium tracking-tight text-balance text-foreground">Hold the line.</p>
            <p className="text-sm text-pretty text-muted-foreground">
              Docker management that shows what&apos;s running, and what&apos;s insecure.
            </p>
          </div>
        </aside>
        <div className="flex min-w-0 flex-col gap-6 px-5 pt-5 pb-6 md:p-8">{children}</div>
      </div>
    </main>
  );
}
