import type { RedactableValue } from "@rampart/shared";
import Link from "next/link";

export function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="flex h-8 items-center bg-group-header px-4 text-xs font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

export function Row({ label, children, mono }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <div className="flex min-h-10 items-center gap-4 border-b border-row-divider px-4 py-2 text-sm">
      <div className="w-44 shrink-0 text-muted-foreground">{label}</div>
      <div className={mono ? "min-w-0 font-mono text-xs break-all text-foreground" : "min-w-0 text-foreground"}>{children}</div>
    </div>
  );
}

export const Muted = ({ children }: { children: React.ReactNode }) => <span className="text-muted-foreground">{children}</span>;

/** Key/value pairs that may have been redacted (labels, options, env). */
export function RedactedRows({ items, empty }: { items: (RedactableValue & { key?: string; name?: string })[]; empty: string }) {
  if (items.length === 0) return <Row label="None">{<Muted>{empty}</Muted>}</Row>;
  return (
    <>
      {items.map((item) => {
        const key = item.key ?? item.name ?? "";
        return (
          <Row key={key} label={key} mono>
            {item.value || <Muted>(empty)</Muted>}
            {item.redacted && <Muted> · redacted</Muted>}
          </Row>
        );
      })}
    </>
  );
}

export function DetailHeader({ back, backHref, title, marker, children }: { back: string; backHref: string; title: string; marker?: string | null; children?: React.ReactNode }) {
  return (
    <header className="flex h-11 shrink-0 items-center justify-between gap-4 border-b border-border px-4">
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <Link href={backHref} className="text-muted-foreground hover:text-foreground">
          {back}
        </Link>
        <span className="text-muted-foreground">/</span>
        <h1 className="truncate font-mono text-sm text-foreground">{title}</h1>
        {marker && <span className="shrink-0 text-xs text-muted-foreground">· {marker}</span>}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </header>
  );
}

/** Shown when the resource was removed (by someone else) while the page was open. */
export function GoneNotice({ what, name, backHref, back }: { what: string; name: string; backHref: string; back: string }) {
  return (
    <div className="flex flex-col gap-2 px-4 py-6 text-sm">
      <p className="text-foreground">
        The {what} <span className="font-mono">{name}</span> was removed, or you no longer have access to it.
      </p>
      <Link href={backHref} className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
        Back to {back}
      </Link>
    </div>
  );
}

/** Containers using a resource, linked. */
export function UsedByRows({ envId, users, extra, empty }: { envId: string; users: { id: string; name: string; state: string }[]; extra?: (u: any) => React.ReactNode; empty: string }) {
  if (users.length === 0) return <Row label="Containers">{<Muted>{empty}</Muted>}</Row>;
  return (
    <>
      {users.map((u) => (
        <div key={u.id} className="flex min-h-10 items-center gap-4 border-b border-row-divider px-4 py-2 text-sm">
          <Link href={`/env/${envId}/containers/${u.id}`} className="w-64 shrink-0 truncate font-mono text-xs text-foreground underline-offset-2 hover:underline">
            {u.name}
          </Link>
          <span className="inline-flex w-24 shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span aria-hidden="true" className={u.state === "running" ? "size-2 rounded-full bg-status-running" : u.state === "restarting" ? "size-2 rounded-full bg-status-restarting" : "size-2 rounded-full bg-status-exited"} />
            {u.state}
          </span>
          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{extra?.(u)}</span>
        </div>
      ))}
    </>
  );
}
