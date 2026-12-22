ALTER TABLE `abuse_report_cases` ADD `role` text DEFAULT 'primary' NOT NULL;--> statement-breakpoint
UPDATE `abuse_report_cases` SET `role` = 'derived' WHERE `report_id` IN (SELECT `id` FROM `abuse_reports` WHERE `idempotency_key` IS NOT NULL);
