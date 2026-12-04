import { globalPermissions } from "@rampart/shared";
import { Hono } from "hono";
import type { AppEnv } from "../../lib/context.ts";
import { errors } from "../../lib/errors.ts";
import { requireAuth } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import { type Me, type SetupStatus, setupSchema } from "./schema.ts";
import type { SetupService } from "./service.ts";

/** Public by necessity: there is no user yet. Guarded by the one-time setup token. */
export function setupRoutes(deps: { setup: SetupService }) {
  return new Hono<AppEnv>()
    .get("/status", (c) => c.json({ needsSetup: deps.setup.needsSetup() } satisfies SetupStatus))
    .post("/", auditAction("setup.create_admin"), validate("json", setupSchema), async (c) => {
      if (!deps.setup.needsSetup()) throw errors.conflict("Setup has already been completed");

      const input = c.req.valid("json");
      if (!deps.setup.verifyToken(input.token)) throw errors.forbidden("Invalid setup token");

      const user = await deps.setup.createFirstAdmin(input);
      annotateAudit(c, {
        userId: user.id,
        targetType: "user",
        targetRef: user.id,
        metadata: { email: user.email, role: "admin" },
      });
      return c.json({ user }, 201);
    });
}

export function meRoutes(deps: { dockerAccess: Me["dockerAccess"] }) {
  // Reachable while blocked on 2FA enrolment: the UI needs it to show the prompt.
  return new Hono<AppEnv>().get("/", requireAuth({ allowWithoutTwoFactor: true }), (c) => {
    const user = c.get("user");
    if (!user) throw errors.unauthorized();
    const roles = c.get("roles");
    const twoFactor = c.get("twoFactor") ?? { enabled: false, required: false, enrolBy: null, blocked: false };
    return c.json({ user, roles, permissions: globalPermissions(roles), twoFactor, dockerAccess: deps.dockerAccess } satisfies Me);
  });
}
