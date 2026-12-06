CREATE INDEX `abuse_mail_messages_report_occurred_idx` ON `abuse_mail_messages` (`report_id`,`occurred_at`);--> statement-breakpoint
CREATE INDEX `abuse_provider_runs_report_created_idx` ON `abuse_provider_runs` (`report_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `jobs_report_status_idx` ON `jobs` (`report_id`,`status`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `site_checks_report_checked_idx` ON `site_checks` (`report_id`,`checked_at`);