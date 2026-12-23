"use client";

import type { LogLine, LogServerMessage } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Input } from "@rampart/ui/components/input";
import { Toggle } from "@rampart/ui/components/toggle";
import { ToggleGroup, ToggleGroupItem } from "@rampart/ui/components/toggle-group";
import { cn } from "@rampart/ui/lib/utils";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDownToLineIcon, DownloadIcon, PauseIcon, PlayIcon, RotateCwIcon, SearchIcon, WrapTextIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAccessChangeHandler } from "@/lib/permissions";
import { CLOSE_REASON, wsUrl } from "@/lib/ws";

/** At most this many lines are kept in the browser (oldest dropped first). */
const MAX_LINES = 10_000;

type Row = { kind: "line"; id: number; line: LogLine } | { kind: "skipped"; id: number; count: number };
type Status = { state: "connecting" | "live" | "ended" | "closed"; message?: string };

function isTyping(target: EventTarget | null) {
  return Boolean((target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable=true], [role=dialog], [role=menu], .xterm"));
}

function Highlighted({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  let at = 0;
  for (let i = lower.indexOf(q); i !== -1; i = lower.indexOf(q, at)) {
    parts.push(text.slice(at, i), <mark key={i} className="rounded-sm bg-primary/40 text-foreground">{text.slice(i, i + q.length)}</mark>);
    at = i + q.length;
  }
  parts.push(text.slice(at));
  return <>{parts}</>;
}

export function LogsTab({ envId, containerId }: { envId: string; containerId: string }) {
  const onAccessChange = useAccessChangeHandler();
  const [rows, setRows] = useState<Row[]>([]);
  const [dropped, setDropped] = useState(0);
  const [status, setStatus] = useState<Status>({ state: "connecting" });
  const [follow, setFollow] = useState(true);
  const [paused, setPaused] = useState(false);
  const [pending, setPending] = useState(0);
  const [wrap, setWrap] = useState(false);
  const [timestamps, setTimestamps] = useState(false);
  const [stream, setStream] = useState<"all" | "stdout" | "stderr">("all");
  const [search, setSearch] = useState("");
  const [attempt, setAttempt] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const nextId = useRef(0);
  const pausedRef = useRef(paused);
  const buffer = useRef<Row[]>([]);
  pausedRef.current = paused;

  // One socket per option set; timestamps change what the server sends.
  useEffect(() => {
    setRows([]);
    setDropped(0);
    setStatus({ state: "connecting" });
    const ws = new WebSocket(
      wsUrl(`/ws/environments/${envId}/containers/${containerId}/logs`, { tail: 500, follow: true, timestamps }),
    );
    const append = (incoming: Row[]) => {
      if (pausedRef.current) {
        buffer.current.push(...incoming);
        setPending(buffer.current.length);
        return;
      }
      setRows((current) => {
        const all = current.concat(incoming);
        if (all.length <= MAX_LINES) return all;
        setDropped((d) => d + (all.length - MAX_LINES));
        return all.slice(all.length - MAX_LINES);
      });
    };
    ws.onopen = () => setStatus({ state: "live" });
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data)) as LogServerMessage;
      if (msg.type === "lines") append(msg.lines.map((line) => ({ kind: "line", id: nextId.current++, line })));
      else if (msg.type === "skipped") append([{ kind: "skipped", id: nextId.current++, count: msg.count }]);
      else if (msg.type === "end") setStatus({ state: "ended", message: "The log stream ended (the container stopped)." });
    };
    ws.onclose = (event) => {
      setStatus((s) =>
        s.state === "ended" ? s : { state: "closed", message: CLOSE_REASON[event.reason] ?? "Disconnected from the log stream." },
      );
      onAccessChange(event.reason);
    };
    return () => ws.close();
  }, [envId, containerId, timestamps, attempt, onAccessChange]);

  function togglePause() {
    if (paused) {
      const flushed = buffer.current;
      buffer.current = [];
      setPending(0);
      setRows((current) => current.concat(flushed).slice(-MAX_LINES));
    }
    setPaused(!paused);
  }

  const visible = useMemo(() => {
    const q = search.toLowerCase();
    return rows.filter((r) => {
      if (r.kind === "skipped") return !q;
      if (stream !== "all" && r.line.stream !== stream) return false;
      return !q || r.line.line.toLowerCase().includes(q);
    });
  }, [rows, stream, search]);

  const virtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 20,
    overscan: 20,
    getItemKey: (i) => visible[i]?.id ?? i,
  });

  // Follow: stay pinned to the newest line.
  useEffect(() => {
    if (follow && !paused && visible.length) virtualizer.scrollToIndex(visible.length - 1, { align: "end" });
  }, [follow, paused, visible.length, virtualizer]);

  // Keyboard: f toggles follow, / focuses search.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
      if (event.key === "f") {
        event.preventDefault();
        setFollow((f) => !f);
      } else if (event.key === "/") {
        event.preventDefault();
        searchRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const downloadHref = `/api/environments/${envId}/containers/${containerId}/logs?${new URLSearchParams({
    timestamps: "true",
    stdout: String(stream !== "stderr"),
    stderr: String(stream !== "stdout"),
  })}`;
  const matches = search ? visible.length : null;

  return (
    <div className="flex h-[calc(100dvh-15rem)] min-h-80 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
        <Toggle pressed={follow} onPressedChange={setFollow} size="sm" variant="outline" aria-label="Follow (f)">
          <ArrowDownToLineIcon />
          Follow
        </Toggle>
        <Button size="sm" variant="outline" onClick={togglePause} aria-label={paused ? "Resume" : "Pause"}>
          {paused ? <PlayIcon data-icon="inline-start" /> : <PauseIcon data-icon="inline-start" />}
          {paused ? `Resume${pending ? ` (${pending} new)` : ""}` : "Pause"}
        </Button>
        <ToggleGroup value={[stream]} onValueChange={(v: string[]) => v[0] && setStream(v[0] as typeof stream)} size="sm" variant="outline" aria-label="Stream">
          <ToggleGroupItem value="all">All</ToggleGroupItem>
          <ToggleGroupItem value="stdout">stdout</ToggleGroupItem>
          <ToggleGroupItem value="stderr">stderr</ToggleGroupItem>
        </ToggleGroup>
        <Toggle pressed={timestamps} onPressedChange={setTimestamps} size="sm" variant="outline">
          Timestamps
        </Toggle>
        <Toggle pressed={wrap} onPressedChange={setWrap} size="sm" variant="outline" aria-label="Wrap lines">
          <WrapTextIcon />
          Wrap
        </Toggle>
        <div className="relative ml-auto w-56">
          <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={searchRef}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setSearch("");
                e.currentTarget.blur();
              }
            }}
            placeholder="Search  /"
            aria-label="Search logs"
            className="h-7 pl-8 text-xs"
          />
        </div>
        {matches !== null && <span className="text-xs tabular-nums text-muted-foreground">{matches} matching</span>}
        <Button size="sm" variant="ghost" nativeButton={false} render={<a href={downloadHref} download />}>
          <DownloadIcon data-icon="inline-start" />
          Download
        </Button>
      </div>

      {(status.state === "closed" || status.state === "ended" || dropped > 0) && (
        <div className="flex items-center gap-3 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
          {dropped > 0 && <span>{dropped} older lines dropped (the browser keeps the last {MAX_LINES.toLocaleString()}).</span>}
          {status.message && <span>{status.message}</span>}
          {status.state !== "live" && status.state !== "connecting" && (
            <Button size="xs" variant="ghost" onClick={() => setAttempt((a) => a + 1)}>
              <RotateCwIcon data-icon="inline-start" />
              Reconnect
            </Button>
          )}
        </div>
      )}

      <div
        ref={scrollRef}
        onWheel={(e) => e.deltaY < 0 && follow && setFollow(false)}
        className="flex-1 overflow-auto font-mono text-xs leading-5"
        role="log"
        aria-live="off"
        aria-label="Container logs"
      >
        {visible.length === 0 && (
          <p className="px-4 py-6 font-sans text-sm text-muted-foreground">
            {status.state === "connecting" ? "Connecting…" : search ? "No lines match." : "No log output yet."}
          </p>
        )}
        <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
          {virtualizer.getVirtualItems().map((item) => {
            const row = visible[item.index];
            if (!row) return null;
            return (
              <div
                key={item.key}
                data-index={item.index}
                ref={virtualizer.measureElement}
                className="absolute left-0 w-full px-4"
                style={{ transform: `translateY(${item.start}px)` }}
              >
                {row.kind === "skipped" ? (
                  <div className="my-0.5 rounded-sm bg-group-header px-2 font-sans text-muted-foreground">
                    Skipped {row.count} lines: the browser fell behind the stream.
                  </div>
                ) : (
                  <div
                    className={cn("text-foreground", wrap ? "break-all whitespace-pre-wrap" : "truncate whitespace-pre")}
                  >
                    {row.line.ts && <span className="mr-2 text-muted-foreground">{row.line.ts.slice(0, 23)}</span>}
                    {/* The stream, not a verdict: many programs log everything to stderr. */}
                    {row.line.stream === "stderr" && <span className="mr-2 text-muted-foreground select-none">stderr</span>}
                    <Highlighted text={row.line.line} query={search} />
                    {row.line.truncated && <span className="ml-1 font-sans text-muted-foreground">(line cut)</span>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
