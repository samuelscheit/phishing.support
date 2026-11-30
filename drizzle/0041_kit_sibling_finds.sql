CREATE TABLE `kit_sibling_finds` (
	`sha256` text NOT NULL,
	`site` text NOT NULL,
	`report_id` INTEGER NOT NULL,
	`found_at` INTEGER DEFAULT (unixepoch() * 1000) NOT NULL,
	PRIMARY KEY(`sha256`, `site`, `report_id`),
	FOREIGN KEY (`report_id`) REFERENCES `abuse_reports`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- Every search so far queued one analysis per site, keyed `analyze-kit-sibling:<site>`, for the report it ran under.
INSERT OR IGNORE INTO `kit_sibling_finds` (`sha256`, `site`, `report_id`, `found_at`)
SELECT `hash`.`value`, substr(`jobs`.`dedupe_key`, length('analyze-kit-sibling:') + 1), `jobs`.`report_id`, `jobs`.`created_at`
FROM `jobs`, json_each(`jobs`.`payload`, '$.hashes') AS `hash`
WHERE `jobs`.`job_type` = 'analyze_kit_sibling'
	AND `jobs`.`dedupe_key` LIKE 'analyze-kit-sibling:%'
	AND `jobs`.`report_id` IN (SELECT `id` FROM `abuse_reports`);
