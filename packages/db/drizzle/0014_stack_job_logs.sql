CREATE TABLE `stack_job_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`stack_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`exit_code` integer,
	`error` text,
	`started_by` text,
	`started_at` integer NOT NULL,
	`finished_at` integer NOT NULL,
	`output` text NOT NULL,
	`line_count` integer NOT NULL,
	`dropped_lines` integer NOT NULL,
	FOREIGN KEY (`stack_id`) REFERENCES `stacks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`environment_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `stack_job_logs_stack_started` ON `stack_job_logs` (`stack_id`,`started_at`);