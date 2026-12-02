-- Tamper evidence: chain columns. Hashing needs SHA-256, which SQLite lacks, so
-- existing rows are backfilled in TypeScript right after migrations run
-- (backfillAuditChain in src/audit-chain.ts), only when unhashed rows exist.
ALTER TABLE `audit_log` ADD `seq` integer;--> statement-breakpoint
ALTER TABLE `audit_log` ADD `outcome` text;--> statement-breakpoint
ALTER TABLE `audit_log` ADD `prev_hash` text;--> statement-breakpoint
ALTER TABLE `audit_log` ADD `hash` text;--> statement-breakpoint
CREATE UNIQUE INDEX `audit_log_seq_unique` ON `audit_log` (`seq`);--> statement-breakpoint
CREATE UNIQUE INDEX `audit_log_prev_hash_unique` ON `audit_log` (`prev_hash`);--> statement-breakpoint
CREATE INDEX `audit_log_env_id_idx` ON `audit_log` (`env_id`);--> statement-breakpoint
CREATE INDEX `audit_log_target_ref_idx` ON `audit_log` (`target_ref`);--> statement-breakpoint
CREATE INDEX `audit_log_outcome_idx` ON `audit_log` (`outcome`);