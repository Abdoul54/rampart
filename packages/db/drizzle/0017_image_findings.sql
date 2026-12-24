ALTER TABLE `findings` ADD `image_id` text;--> statement-breakpoint
ALTER TABLE `findings` ADD `image_ref` text;--> statement-breakpoint
ALTER TABLE `findings` ADD `secrets` text;--> statement-breakpoint
ALTER TABLE `findings` ADD `accepted_secrets` text;--> statement-breakpoint
ALTER TABLE `scans` ADD `lost_connections` integer DEFAULT 0 NOT NULL;