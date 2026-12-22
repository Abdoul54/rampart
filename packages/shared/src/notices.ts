import { z } from "zod";

/**
 * Notes shown to a user until they dismiss them, then never again, on any
 * device (user_notices):
 * - `2fa_step`: the checklist's "Turn on two-factor";
 * - `2fa_account`: the recommendation on /settings/account;
 * - `2fa_optional`: for the admins of an install upgraded to 0.8, that
 *   requiring 2FA is now a choice (only the migration creates it).
 */
export const USER_NOTICES = ["2fa_step", "2fa_account", "2fa_optional"] as const;
export const userNoticeSchema = z.enum(USER_NOTICES);
export type UserNotice = z.infer<typeof userNoticeSchema>;
