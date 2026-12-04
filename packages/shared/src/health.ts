import { z } from "zod";

export const healthSchema = z.object({
  status: z.enum(["ok", "degraded"]),
  version: z.string(),
  checks: z.object({
    database: z.enum(["ok", "error"]),
    /**
     * The UI server the API supervises in the image. "external" when this
     * process doesn't run it (development: `next dev` runs on its own).
     */
    ui: z.enum(["up", "starting", "restarting", "stopped", "external"]),
  }),
});

export type Health = z.infer<typeof healthSchema>;
