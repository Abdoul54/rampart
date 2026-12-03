CREATE TABLE `posture_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`environment_id` text NOT NULL,
	`day` text NOT NULL,
	`score` integer NOT NULL,
	`grade` text NOT NULL,
	`critical_findings` integer NOT NULL,
	`high_findings` integer NOT NULL,
	`medium_findings` integer NOT NULL,
	`low_findings` integer NOT NULL,
	`critical_cves` integer,
	`containers_running` integer NOT NULL,
	`containers_total` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`environment_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `posture_snapshots_env_day` ON `posture_snapshots` (`environment_id`,`day`);--> statement-breakpoint
CREATE TABLE `user_onboarding` (
	`user_id` text PRIMARY KEY NOT NULL,
	`posture_viewed_at` integer,
	`dismissed_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
