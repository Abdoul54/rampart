CREATE TABLE `environments` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`type` text DEFAULT 'local' NOT NULL,
	`endpoint` text NOT NULL,
	`status` text DEFAULT 'unknown' NOT NULL,
	`last_seen_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `environments_name_unique` ON `environments` (lower("name"));--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_user_roles` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`role_id` text NOT NULL,
	`environment_id` text,
	`created_at` integer NOT NULL,
	`created_by` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`role_id`) REFERENCES `roles`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`environment_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- Scoped grants created before this migration point at environments that could not
-- exist yet: drop them (the copy also runs with FKs enforced inside the migration
-- transaction, where PRAGMA foreign_keys is a no-op).
INSERT INTO `__new_user_roles`("id", "user_id", "role_id", "environment_id", "created_at", "created_by") SELECT "id", "user_id", "role_id", "environment_id", "created_at", "created_by" FROM `user_roles` WHERE "environment_id" IS NULL;--> statement-breakpoint
DROP TABLE `user_roles`;--> statement-breakpoint
ALTER TABLE `__new_user_roles` RENAME TO `user_roles`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `user_roles_user_id_idx` ON `user_roles` (`user_id`);--> statement-breakpoint
-- Hand-fixed: drizzle-kit splits expression indexes on commas.
CREATE UNIQUE INDEX `user_roles_unique_grant` ON `user_roles` (`user_id`,`role_id`,coalesce(`environment_id`, ''));