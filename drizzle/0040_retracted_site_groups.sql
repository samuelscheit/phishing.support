CREATE TABLE `retracted_site_groups` (
	`site_group` text PRIMARY KEY NOT NULL,
	`submission_id` INTEGER NOT NULL,
	`reason` text NOT NULL,
	`created_at` INTEGER DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE cascade
);
