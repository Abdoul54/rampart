CREATE TABLE `user_notices` (
	`user_id` text NOT NULL,
	`notice` text NOT NULL,
	`created_at` integer NOT NULL,
	`dismissed_at` integer,
	PRIMARY KEY(`user_id`, `notice`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- Requiring 2FA becomes a choice (off, admins, everyone) and new installs start
-- with it off. The old default ("on", for admins) was never written to
-- app_settings, so an install that has users and no row was requiring it:
-- write it down, or this upgrade would switch it off silently.
INSERT INTO `app_settings` (`key`, `value`, `updated_at`, `updated_by`)
SELECT 'security.require_2fa',
	CASE WHEN o.`value` = 'false' THEN '"off"' ELSE '"admins"' END,
	coalesce(o.`updated_at`, unixepoch() * 1000),
	o.`updated_by`
FROM (SELECT 1) LEFT JOIN `app_settings` o ON o.`key` = 'security.require_2fa_admins'
WHERE EXISTS (SELECT 1 FROM `users`);--> statement-breakpoint
DELETE FROM `app_settings` WHERE `key` = 'security.require_2fa_admins';--> statement-breakpoint
-- Tell the admins who can change it (global grant, already joined), once, where
-- it is still required.
INSERT INTO `user_notices` (`user_id`, `notice`, `created_at`)
SELECT u.`id`, '2fa_optional', unixepoch() * 1000 FROM `users` u
WHERE EXISTS (SELECT 1 FROM `app_settings` WHERE `key` = 'security.require_2fa' AND `value` = '"admins"')
	AND EXISTS (SELECT 1 FROM `user_roles` r WHERE r.`user_id` = u.`id` AND r.`role_id` = 'admin' AND r.`environment_id` IS NULL)
	AND EXISTS (SELECT 1 FROM `accounts` a WHERE a.`user_id` = u.`id` AND a.`password` IS NOT NULL);--> statement-breakpoint
-- A checklist someone finished must not come back for its new step.
INSERT INTO `user_notices` (`user_id`, `notice`, `created_at`, `dismissed_at`)
SELECT `id`, '2fa_step', unixepoch() * 1000, unixepoch() * 1000 FROM `users`;--> statement-breakpoint
-- And nobody who already uses 2FA gets it recommended.
INSERT INTO `user_notices` (`user_id`, `notice`, `created_at`, `dismissed_at`)
SELECT `id`, '2fa_account', unixepoch() * 1000, unixepoch() * 1000 FROM `users` WHERE `two_factor_enabled` = 1;
