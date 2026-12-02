CREATE TABLE `stacks` (
	`id` text PRIMARY KEY NOT NULL,
	`environment_id` text NOT NULL,
	`name` text NOT NULL,
	`compose_yaml` text NOT NULL,
	`env_file` text,
	`git_repo` text,
	`git_ref` text,
	`deployed_at` integer,
	`deployed_hash` text,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`environment_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stacks_env_name_unique` ON `stacks` (`environment_id`,`name`);