CREATE TABLE `mjp_sessions` (
	`id` INTEGER PRIMARY KEY NOT NULL,
	`jsession_id` text DEFAULT '' NOT NULL,
	`xsrf_token` text DEFAULT '' NOT NULL,
	`user_display_name` text,
	`user_safe_id` text,
	`inactivity_timeout` INTEGER,
	`absolute_timeout` INTEGER,
	`last_keep_alive_at` INTEGER,
	`status` text DEFAULT 'disconnected' NOT NULL,
	`last_error` text,
	`incoming_count` INTEGER DEFAULT 0 NOT NULL,
	`incoming_unread_count` INTEGER DEFAULT 0 NOT NULL,
	`latest_incoming_at` INTEGER,
	`last_incoming_sync_at` INTEGER,
	`updated_at` INTEGER DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `mjp_submissions` (
	`id` INTEGER PRIMARY KEY NOT NULL,
	`campaign_id` INTEGER NOT NULL,
	`authority_id` text NOT NULL,
	`authority_name` text NOT NULL,
	`reader_safe_id` text,
	`kind` text NOT NULL,
	`subject` text NOT NULL,
	`message_uuid` text,
	`status` text DEFAULT 'queued' NOT NULL,
	`remote_status` text,
	`case_reference` text,
	`attachment_names` text DEFAULT '[]' NOT NULL,
	`member_keys` text DEFAULT '[]' NOT NULL,
	`site_count` INTEGER DEFAULT 0 NOT NULL,
	`receipt_meta` text,
	`sent_at` INTEGER,
	`last_synced_at` INTEGER,
	`last_error` text,
	`created_at` INTEGER DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` INTEGER DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`campaign_id`) REFERENCES `campaigns`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `mjp_submissions_campaign_created_idx` ON `mjp_submissions` (`campaign_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `mjp_submissions_status_idx` ON `mjp_submissions` (`status`);--> statement-breakpoint
CREATE INDEX `mjp_submissions_message_uuid_idx` ON `mjp_submissions` (`message_uuid`);