CREATE TABLE `agent_enrollments` (
	`id` text PRIMARY KEY NOT NULL,
	`environment_id` text NOT NULL,
	`secret_hash` text NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`used_from_ip` text,
	FOREIGN KEY (`environment_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `agent_enrollments_env` ON `agent_enrollments` (`environment_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `agents` (
	`environment_id` text PRIMARY KEY NOT NULL,
	`public_key` text,
	`key_fingerprint` text,
	`enrolled_at` integer,
	`revoked_at` integer,
	`mode` text,
	`version` text,
	`protocol` integer,
	`hostname` text,
	`remote_address` text,
	`last_connected_at` integer,
	`first_connected_at` integer,
	`seen_addresses` text DEFAULT '[]' NOT NULL,
	FOREIGN KEY (`environment_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE cascade
);
