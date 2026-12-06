import { auditExportQuerySchema, auditListQuerySchema } from "@rampart/shared";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import type { AppEnv } from "../../lib/context.ts";
import { errors } from "../../lib/errors.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { CSV_HEADER, csvRow } from "./export.ts";
import { auditAction, auditRead } from "./middleware.ts";
import type { NotificationFact } from "../notifications/facts.ts";
import type { AuditService } from "./query.ts";
import { annotateAudit } from "./service.ts";

/** Filters minus empty values, for the export's own audit row. */
function usedFilters(query: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(query).filter(([k, v]) => k !== "format" && v !== undefined && v !== ""));
}

/**
 * Read-only audit API (audit:read). There are no update or delete routes, by
 * design (CLAUDE.md rule 1), and a test asserts it.
 */
export function auditRoutes(deps: { audit: AuditService; notify?: ((fact: NotificationFact) => void) | undefined }) {
  const { audit } = deps;
  const READ = requirePermission("audit:read");

  return new Hono<AppEnv>()
    .get("/", READ, validate("query", auditListQuerySchema), (c) => {
      const { cursor, limit, ...filters } = c.req.valid("query");
      return c.json(audit.list(filters, { cursor, limit }));
    })
    .get("/actors", READ, (c) => c.json({ actors: audit.actors() }))
    .get("/export", auditRead("audit.export"), READ, validate("query", auditExportQuerySchema), (c) => {
      const { format, ...filters } = c.req.valid("query");
      const total = audit.count(filters);
      const rows = Math.min(total, audit.exportCap);
      annotateAudit(c, {
        metadata: { format, filters: usedFilters(filters), rows, capped: total > audit.exportCap },
      });

      const stamp = new Date().toISOString().replaceAll(":", "-").slice(0, 19);
      c.header("Content-Type", format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8");
      c.header("Content-Disposition", `attachment; filename="rampart-audit-${stamp}.${format}"`);
      c.header("Cache-Control", "no-store");
      c.header("X-Rampart-Export-Rows", String(rows));
      c.header("X-Rampart-Export-Capped", String(total > audit.exportCap));

      return stream(c, async (out) => {
        let first = true;
        await out.write(format === "csv" ? `${CSV_HEADER}\n` : "[");
        for (const chunk of audit.iterate(filters)) {
          let text = "";
          if (format === "csv") {
            text = `${chunk.map(csvRow).join("\n")}\n`;
          } else {
            for (const e of chunk) {
              text += `${first ? "\n" : ",\n"}${JSON.stringify(e)}`;
              first = false;
            }
          }
          await out.write(text);
        }
        if (format === "json") await out.write("\n]\n");
      });
    })
    .post("/verify", auditAction("audit.verify"), READ, async (c) => {
      const result = await audit.verify();
      if (!result.ok) deps.notify?.({ type: "audit.chain_failed", rows: result.rows, brokenAt: result.brokenAt, trigger: "manual" });
      annotateAudit(c, {
        metadata: result.ok
          ? { ok: true, rows: result.rows, head: result.head }
          : { ok: false, rows: result.rows, brokenAt: result.brokenAt },
      });
      return c.json({ result });
    })
    .get("/:id", READ, (c) => {
      const entry = audit.get(c.req.param("id"));
      if (!entry) throw errors.notFound("Audit entry not found");
      return c.json({ entry });
    });
}
