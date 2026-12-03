CREATE TABLE `cve_first_seen` (
	`environment_id` text NOT NULL,
	`cve_id` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	PRIMARY KEY(`environment_id`, `cve_id`),
	FOREIGN KEY (`environment_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- Backfill from the scan history still on disk: the earliest finished scan of
-- each environment that found the CVE (scan detail rows are pruned, so this is
-- the best lower bound left).
INSERT OR IGNORE INTO `cve_first_seen` (`environment_id`, `cve_id`, `first_seen_at`)
SELECT s.`environment_id`, v.`cve_id`, MIN(s.`finished_at`)
FROM `vulnerabilities` v
JOIN `scans` s ON s.`id` = v.`scan_id`
WHERE s.`status` = 'done' AND s.`finished_at` IS NOT NULL
GROUP BY s.`environment_id`, v.`cve_id`;
