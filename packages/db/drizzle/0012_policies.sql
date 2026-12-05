CREATE TABLE `policies` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`spec` text NOT NULL,
	`created_by` text,
	`updated_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `policies_name_unique` ON `policies` (`name`);--> statement-breakpoint
CREATE TABLE `policy_overrides` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`environment_id` text NOT NULL,
	`stack_id` text NOT NULL,
	`stack_name` text NOT NULL,
	`user_id` text,
	`reason` text NOT NULL,
	`policy_id` text NOT NULL,
	`policy_name` text NOT NULL,
	`policy_fingerprint` text NOT NULL,
	`reference_policy_id` text,
	`reference_policy_name` text,
	`reference_fingerprint` text,
	`items` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `policy_overrides_stack` ON `policy_overrides` (`stack_id`,`created_at`);--> statement-breakpoint
ALTER TABLE `environments` ADD `policy_id` text DEFAULT 'baseline' NOT NULL;--> statement-breakpoint
ALTER TABLE `stacks` ADD `policy_id` text;--> statement-breakpoint
ALTER TABLE `stacks` ADD `policy_override_id` text;--> statement-breakpoint
ALTER TABLE `stacks` ADD `deploy_override_id` text;--> statement-breakpoint
CREATE TRIGGER `policy_overrides_no_update`
BEFORE UPDATE ON `policy_overrides`
BEGIN
	SELECT RAISE(ABORT, 'policy_overrides is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER `policy_overrides_no_delete`
BEFORE DELETE ON `policy_overrides`
BEGIN
	SELECT RAISE(ABORT, 'policy_overrides is append-only');
END;
