CREATE TABLE `email_inputs` (
	`submission_id` INTEGER PRIMARY KEY NOT NULL,
	`sha256` text NOT NULL,
	`size` INTEGER NOT NULL,
	FOREIGN KEY (`submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mail_ingest_items` (
	`mailbox` text NOT NULL,
	`uid_validity` INTEGER NOT NULL,
	`uid` INTEGER NOT NULL,
	`item_index` INTEGER NOT NULL,
	`submission_id` INTEGER NOT NULL,
	FOREIGN KEY (`submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mail_ingest_items_mailbox_uid_item_unique` ON `mail_ingest_items` (`mailbox`,`uid_validity`,`uid`,`item_index`);--> statement-breakpoint
CREATE INDEX `mail_ingest_items_submission_idx` ON `mail_ingest_items` (`submission_id`);--> statement-breakpoint
CREATE TABLE `website_receipts` (
	`id` text PRIMARY KEY NOT NULL,
	`submission_id` INTEGER NOT NULL,
	`requested_url` text NOT NULL,
	`resolved_url` text,
	`instructions` text,
	`visit_submission_id` INTEGER,
	`created_at` INTEGER DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`visit_submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `website_receipts_submission_created_idx` ON `website_receipts` (`submission_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `website_receipts_visit_submission_idx` ON `website_receipts` (`visit_submission_id`);--> statement-breakpoint
CREATE TABLE `ownership_reviews` (
	`id` INTEGER PRIMARY KEY NOT NULL,
	`submission_id` INTEGER NOT NULL,
	`site` text NOT NULL,
	`status` text NOT NULL,
	`evidence` text NOT NULL,
	`attempts` INTEGER NOT NULL,
	`reason` text NOT NULL,
	`held_at` INTEGER NOT NULL,
	`updated_at` INTEGER NOT NULL,
	FOREIGN KEY (`submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `ownership_reviews_status_held` ON `ownership_reviews` (`status`,`held_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `ownership_reviews_active` ON `ownership_reviews` (`submission_id`,`site`) WHERE "ownership_reviews"."status" in ('checking','operator','approved');--> statement-breakpoint
CREATE TABLE `case_notifications` (
	`id` INTEGER PRIMARY KEY NOT NULL,
	`subscription_id` INTEGER NOT NULL,
	`kind` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`created_at` INTEGER NOT NULL,
	`due_at` INTEGER NOT NULL,
	`attempts` INTEGER DEFAULT 0 NOT NULL,
	`attempted_at` INTEGER,
	`confirm_hash` text,
	`unsubscribe_hash` text,
	FOREIGN KEY (`subscription_id`) REFERENCES `case_subscriptions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `case_notifications_subscription_idx` ON `case_notifications` (`subscription_id`);--> statement-breakpoint
CREATE INDEX `case_notifications_due_idx` ON `case_notifications` (`status`,`due_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `case_notifications_confirm_unique` ON `case_notifications` (`confirm_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `case_notifications_unsubscribe_unique` ON `case_notifications` (`unsubscribe_hash`);--> statement-breakpoint
CREATE TABLE `case_subscriptions` (
	`id` INTEGER PRIMARY KEY NOT NULL,
	`submission_id` INTEGER NOT NULL,
	`email` text NOT NULL,
	`locale` text NOT NULL,
	`requested_at` INTEGER NOT NULL,
	`verified_at` INTEGER,
	`expires_at` INTEGER NOT NULL,
	`next_check_at` INTEGER,
	`observation` text,
	FOREIGN KEY (`submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `case_subscriptions_submission_email_unique` ON `case_subscriptions` (`submission_id`,`email`);--> statement-breakpoint
CREATE INDEX `case_subscriptions_expires_idx` ON `case_subscriptions` (`expires_at`);--> statement-breakpoint
CREATE INDEX `case_subscriptions_due_idx` ON `case_subscriptions` (`next_check_at`);--> statement-breakpoint
CREATE TABLE `notification_requests` (
	`id` INTEGER PRIMARY KEY NOT NULL,
	`submission_id` INTEGER NOT NULL,
	`email_hash` text NOT NULL,
	`source_hash` text NOT NULL,
	`requested_at` INTEGER NOT NULL,
	FOREIGN KEY (`submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `notification_requests_time_idx` ON `notification_requests` (`requested_at`);--> statement-breakpoint
CREATE INDEX `notification_requests_email_idx` ON `notification_requests` (`email_hash`,`requested_at`);--> statement-breakpoint
CREATE INDEX `notification_requests_source_idx` ON `notification_requests` (`source_hash`,`requested_at`);--> statement-breakpoint
CREATE INDEX `notification_requests_case_idx` ON `notification_requests` (`submission_id`,`requested_at`);--> statement-breakpoint
DROP INDEX `abuse_reports_tracking_token_hash_unique`;--> statement-breakpoint
ALTER TABLE `abuse_reports` DROP COLUMN `tracking_token_hash`;--> statement-breakpoint
ALTER TABLE `abuse_provider_routes` ADD `draft_revision` INTEGER DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `mjp_submissions` ADD `approved_filing` text;--> statement-breakpoint
ALTER TABLE `mjp_submissions` ADD `dispatch_token` text;
--> statement-breakpoint
-- Earlier approvals did not retain the reviewed files. Keep any message ID for reconciliation.
UPDATE mjp_submissions
SET status = 'paused', last_error = 'No approved document snapshot. Prepare and approve a new filing.'
WHERE status IN ('queued', 'sending') AND message_uuid IS NULL AND approved_filing IS NULL;
