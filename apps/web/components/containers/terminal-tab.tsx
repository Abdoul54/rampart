"use client";

import "@xterm/xterm/css/xterm.css";
import { EXEC_SHELLS, type ExecServerMessage, type ExecShell, execUserSchema } from "@rampart/shared";
import { Alert, AlertDescription, AlertTitle } from "@rampart/ui/components/alert";
import { Button } from "@rampart/ui/components/button";
import { Field, FieldError, FieldLabel } from "@rampart/ui/components/field";
import { Input } from "@rampart/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rampart/ui/components/select";
import { WarningText } from "@rampart/ui/components/notice-text";
import { TerminalSquareIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useAccessChangeHandler } from "@/lib/permissions";
import { CLOSE_REASON, wsUrl } from "@/lib/ws";

type Ready = Extract<ExecServerMessage, { type: "ready" }>;
type Phase = { kind: "idle" } | { kind: "connecting" } | { kind: "open"; ready: Ready; startedAt: number } | { kind: "ended"; message: string };

/**
 * Our tokens, for xterm (it can't read CSS variables). brightBlack is the muted
 * text colour, not "disabled": programs print readable text in it (4.5:1 rule).
 * The other ANSI colours belong to the program's output, not to our palette.
 */
const THEME = {
  background: "#0b0f15",
  foreground: "#e6eaf0",
  cursor: "#7357f6",
  cursorAccent: "#0b0f15",
  selectionBackground: "#243041",
  black: "#06080c",
  brightBlack: "#8c98aa",
  red: "#f2777a",
  brightRed: "#f2777a",
  green: "#3dcb8c",
  brightGreen: "#3dcb8c",
  yellow: "#e3c55b",
  brightYellow: "#e3c55b",
  blue: "#6fa8ff",
  brightBlue: "#6fa8ff",
  magenta: "#a78bfa",
  brightMagenta: "#a78bfa",
  cyan: "#67c7d9",
  brightCyan: "#67c7d9",
  white: "#e6eaf0",
  brightWhite: "#ffffff",
};

function formatLeft(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

export function TerminalTab({ envId, containerId, defaultUser }: { envId: string; containerId: string; defaultUser: string }) {
  const onAccessChange = useAccessChangeHandler();
  const [shell, setShell] = useState<ExecShell>("sh");
  const [user, setUser] = useState("");
  const [userError, setUserError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [warning, setWarning] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const hostRef = useRef<HTMLDivElement>(null);
  const teardown = useRef<(() => void) | null>(null);

  useEffect(() => () => teardown.current?.(), []);
  useEffect(() => {
    if (phase.kind !== "open") return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [phase.kind]);

  async function connect() {
    const trimmed = user.trim();
    if (trimmed && !execUserSchema.safeParse(trimmed).success) {
      setUserError("Use user, uid, user:group or uid:gid");
      return;
    }
    setUserError(null);
    setWarning(null);
    setPhase({ kind: "connecting" });
    teardown.current?.();

    const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
    const host = hostRef.current;
    if (!host) return;
    host.innerHTML = "";
    const term = new Terminal({
      fontFamily: '"Martian Mono Variable", ui-monospace, monospace',
      fontSize: 12,
      lineHeight: 1.25,
      cursorBlink: true,
      theme: THEME,
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    fit.fit();

    const ws = new WebSocket(
      wsUrl(`/ws/environments/${envId}/containers/${containerId}/exec`, {
        shell,
        user: trimmed || undefined,
        cols: term.cols,
        rows: term.rows,
      }),
    );
    ws.binaryType = "arraybuffer";
    const encoder = new TextEncoder();
    let ended = false;

    ws.onmessage = (event) => {
      if (typeof event.data !== "string") {
        term.write(new Uint8Array(event.data as ArrayBuffer));
        return;
      }
      const msg = JSON.parse(event.data) as ExecServerMessage;
      if (msg.type === "ready") {
        setPhase({ kind: "open", ready: msg, startedAt: Date.now() });
        term.focus();
      } else if (msg.type === "warning") {
        setWarning(
          msg.reason === "idle"
            ? `No input for a while: closing in ${formatLeft(msg.closesInMs)}. Type anything to stay connected.`
            : `The 1 hour limit is near: closing in ${formatLeft(msg.closesInMs)}.`,
        );
      } else if (msg.type === "ended") {
        ended = true;
        setWarning(null);
        setPhase({ kind: "ended", message: msg.message ?? CLOSE_REASON[msg.reason] ?? "The session ended." });
      }
    };
    ws.onclose = (event) => {
      onAccessChange(event.reason);
      if (!ended) {
        setPhase({
          kind: "ended",
          message: CLOSE_REASON[event.reason] ?? (event.code === 1006 ? "Couldn't connect, or the connection dropped." : "Disconnected."),
        });
      }
    };
    const input = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(encoder.encode(data));
      setWarning((w) => (w?.startsWith("No input") ? null : w));
    });
    const resize = term.onResize(({ cols, rows }) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "resize", cols, rows }));
    });
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(host);

    teardown.current = () => {
      observer.disconnect();
      input.dispose();
      resize.dispose();
      ws.close();
      term.dispose();
    };
  }

  const open = phase.kind === "open" ? phase : null;
  const left = open ? open.ready.maxDurationMs - (now - open.startedAt) : 0;
  const shellItems = EXEC_SHELLS.map((s) => ({ value: s, label: s }));

  return (
    <div className="flex h-[calc(100dvh-15rem)] min-h-80 flex-col">
      {open && (open.ready.privileged || open.ready.root) && (
        <div className="border-b border-border px-4 py-2">
          <Alert variant="warning">
            <AlertTitle>{open.ready.privileged ? "Privileged container" : "Running as root"}</AlertTitle>
            <AlertDescription>
              {open.ready.privileged
                ? "This container is privileged: a shell here can reach the host's devices and kernel. Be careful."
                : `This shell runs as root (${open.ready.user}). Mistakes here can damage the container's data.`}
            </AlertDescription>
          </Alert>
        </div>
      )}

      {phase.kind === "idle" || phase.kind === "ended" ? (
        <div className="flex flex-wrap items-end gap-3 border-b border-border px-4 py-3">
          <Field className="w-28">
            <FieldLabel htmlFor="exec-shell">Shell</FieldLabel>
            <Select items={shellItems} value={shell} onValueChange={(v) => setShell(v as ExecShell)}>
              <SelectTrigger id="exec-shell" size="sm" className="font-mono">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {shellItems.map((i) => (
                  <SelectItem key={i.value} value={i.value} className="font-mono">
                    {i.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field className="w-56" data-invalid={Boolean(userError)}>
            <FieldLabel htmlFor="exec-user">User (optional)</FieldLabel>
            <Input
              id="exec-user"
              value={user}
              onChange={(e) => setUser(e.target.value)}
              placeholder={defaultUser || "container default"}
              className="h-7 font-mono text-xs"
              aria-invalid={Boolean(userError)}
            />
            {userError && <FieldError>{userError}</FieldError>}
          </Field>
          <Button size="sm" onClick={() => void connect()}>
            <TerminalSquareIcon data-icon="inline-start" />
            {phase.kind === "ended" ? "Reconnect" : "Connect"}
          </Button>
          {phase.kind === "ended" && <span className="pb-1 text-sm text-muted-foreground">{phase.message}</span>}
        </div>
      ) : (
        <div className="flex h-9 items-center gap-3 border-b border-row-divider px-4 text-xs text-muted-foreground">
          {open ? (
            <>
              <span className="font-mono text-foreground">{open.ready.shell}</span>
              <span>
                as <span className="font-mono text-foreground">{open.ready.user}</span>
              </span>
              <span className="tabular-nums">{formatLeft(left)} left</span>
              <span>Closes after 15 min without input. Nothing you type is recorded.</span>
              <Button size="xs" variant="ghost" className="ml-auto" onClick={() => teardown.current?.()}>
                Disconnect
              </Button>
            </>
          ) : (
            <span>Connecting…</span>
          )}
        </div>
      )}

      {warning && <WarningText as="div" className="border-b border-border bg-group-header px-4 py-1.5 text-xs">{warning}</WarningText>}

      <div className="relative flex-1 bg-panel p-2">
        <div ref={hostRef} className="h-full w-full" />
        {phase.kind === "idle" && (
          <p className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
            Pick a shell and connect. Nothing connects until you do.
          </p>
        )}
      </div>
    </div>
  );
}
