CREATE TABLE `cve_acceptances` (
	`id` text PRIMARY KEY NOT NULL,
	`environment_id` text NOT NULL,
	`repository` text NOT NULL,
	`cve_id` text NOT NULL,
	`reason` text NOT NULL,
	`accepted_by` text,
	`accepted_at` integer NOT NULL,
	`accepted_until` integer NOT NULL,
	`ended_at` integer,
	`ended_by` text,
	`end_reason` text,
	FOREIGN KEY (`environment_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`accepted_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`ended_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `cve_acceptances_scope` ON `cve_acceptances` (`environment_id`,`repository`,`cve_id`);--> statement-breakpoint
CREATE TABLE `image_secrets` (
	`id` text PRIMARY KEY NOT NULL,
	`scan_id` text NOT NULL,
	`path` text NOT NULL,
	`layer_diff_id` text,
	`rule_id` text NOT NULL,
	`category` text NOT NULL,
	`title` text NOT NULL,
	`severity` text NOT NULL,
	FOREIGN KEY (`scan_id`) REFERENCES `scans`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `image_secrets_scan` ON `image_secrets` (`scan_id`);--> statement-breakpoint
CREATE TABLE `scans` (
	`id` text PRIMARY KEY NOT NULL,
	`environment_id` text NOT NULL,
	`image_id` text NOT NULL,
	`image_ref` text,
	`repositories` text NOT NULL,
	`repo_digests` text NOT NULL,
	`scanner` text NOT NULL,
	`scanner_version` text,
	`db_updated_at` integer,
	`status` text NOT NULL,
	`trigger` text NOT NULL,
	`requested_by` text,
	`queued_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`error` text,
	`summary` text,
	FOREIGN KEY (`environment_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`requested_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `scans_image` ON `scans` (`image_id`,`finished_at`);--> statement-breakpoint
CREATE INDEX `scans_status` ON `scans` (`status`);--> statement-breakpoint
CREATE INDEX `scans_env` ON `scans` (`environment_id`,`queued_at`);--> statement-breakpoint
CREATE TABLE `vulnerabilities` (
	`id` text PRIMARY KEY NOT NULL,
	`scan_id` text NOT NULL,
	`cve_id` text NOT NULL,
	`pkg_name` text NOT NULL,
	`pkg_path` text,
	`target` text NOT NULL,
	`installed_version` text NOT NULL,
	`fixed_version` text,
	`severity` text NOT NULL,
	`title` text,
	FOREIGN KEY (`scan_id`) REFERENCES `scans`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `vulnerabilities_scan` ON `vulnerabilities` (`scan_id`,`severity`);--> statement-breakpoint
CREATE INDEX `vulnerabilities_cve` ON `vulnerabilities` (`cve_id`);