import { z } from "zod";
import { userNoticeSchema } from "./notices.ts";
import { roleAssignmentSchema } from "./rbac.ts";

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

export const emailSchema = z.email("Enter a valid email address").max(254).toLowerCase();

export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Use at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH, `Use at most ${PASSWORD_MAX_LENGTH} characters`);

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, "Enter your password").max(PASSWORD_MAX_LENGTH),
});

export type LoginInput = z.infer<typeof loginSchema>;

/** First-run setup: creates the first admin. Only accepted while no user exists. */
export const setupSchema = z.object({
  token: z.string().trim().min(1, "Paste the setup token from the API logs").max(256),
  name: z.string().trim().min(1, "Enter your name").max(100),
  email: emailSchema,
  password: passwordSchema,
});

export type SetupInput = z.infer<typeof setupSchema>;

export const setupStatusSchema = z.object({
  needsSetup: z.boolean(),
});

export type SetupStatus = z.infer<typeof setupStatusSchema>;

export const publicUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
});

export type PublicUser = z.infer<typeof publicUserSchema>;

export const meSchema = z.object({
  user: publicUserSchema,
  roles: z.array(roleAssignmentSchema),
  permissions: z.array(z.string()),
  twoFactor: z.object({
    enabled: z.boolean(),
    required: z.boolean(),
    enrolBy: z.string().nullable(),
    blocked: z.boolean(),
  }),
  /** One-time notes to show this user (the checklist carries its own). */
  notices: z.array(userNoticeSchema),
  /**
   * How this Rampart reaches Docker. `direct-socket`: it runs in a container
   * with the Docker socket mounted, the quick-try `docker run` (no socket
   * proxy). `proxy`: anything else (the compose install, or development).
   */
  dockerAccess: z.enum(["proxy", "direct-socket"]),
});

export type Me = z.infer<typeof meSchema>;
