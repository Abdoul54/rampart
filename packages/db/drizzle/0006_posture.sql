CREATE TABLE `finding_events` (
	`id` text PRIMARY KEY NOT NULL,
	`finding_id` text NOT NULL,
	`at` integer NOT NULL,
	`from_status` text,
	`to_status` text NOT NULL,
	`actor_id` text,
	`reason` text,
	`accepted_until` integer,
	FOREIGN KEY (`finding_id`) REFERENCES `findings`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `finding_events_finding` ON `finding_events` (`finding_id`,`at`);--> statement-breakpoint
CREATE TABLE `findings` (
	`id` text PRIMARY KEY NOT NULL,
	`environment_id` text NOT NULL,
	`rule_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_ref` text NOT NULL,
	`project` text,
	`severity` text NOT NULL,
	`status` text NOT NULL,
	`detail` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`status_changed_at` integer NOT NULL,
	`accepted_by` text,
	`reason` text,
	`accepted_until` integer,
	FOREIGN KEY (`environment_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`accepted_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `findings_identity` ON `findings` (`environment_id`,`rule_id`,`target_ref`);--> statement-breakpoint
CREATE INDEX `findings_env_status` ON `findings` (`environment_id`,`status`);