CREATE TABLE `brand_channel_discoveries` (
	`domain` text PRIMARY KEY NOT NULL,
	`brand_name` text NOT NULL,
	`status` text NOT NULL,
	`owner_id` text,
	`candidate` text,
	`rejection` text,
	`checked_at` INTEGER NOT NULL,
	`next_attempt_at` INTEGER,
	FOREIGN KEY (`owner_id`) REFERENCES `brand_owners`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `brand_owner_changes` (
	`id` INTEGER PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`actor` text NOT NULL,
	`reason` text NOT NULL,
	`before` text,
	`after` text NOT NULL,
	`created_at` INTEGER DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `brand_owners`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `brand_owner_changes_owner_idx` ON `brand_owner_changes` (`owner_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `brand_owner_domains` (
	`domain` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `brand_owners`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `brand_owner_domains_owner_idx` ON `brand_owner_domains` (`owner_id`);--> statement-breakpoint
CREATE TABLE `brand_owners` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`domain_pattern` text,
	`channel` text NOT NULL,
	`confidence` text NOT NULL,
	`source` text NOT NULL,
	`quote` text NOT NULL,
	`checked_at` INTEGER NOT NULL,
	`added_by` text NOT NULL,
	`transfer_basis` text,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` INTEGER DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` INTEGER DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `abuse_provider_routes_registry_key_idx` ON `abuse_provider_routes` (`provider_registry_key`);
--> statement-breakpoint
-- The brand owners researched by hand (docs/design/brand-owner-reporting.md, section 1), checked 2026-12-06.
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('paypal', 'PayPal', NULL, '{"kind": "email", "address": "phishing@paypal.com"}', 'verified', 'https://www.paypal.com/us/security/report-fraud', 'To report a phishing email or other questionable messages, forward the entire email to phishing@paypal.com and delete it from your inbox.', 1796515200000, 'migration', 'dpf', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('paypal.com', 'paypal'), ('paypal.de', 'paypal'), ('paypal.me', 'paypal');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (1, 'paypal', 'migration', 'researched by hand', NULL, '{"id": "paypal", "name": "PayPal", "domains": ["paypal.com", "paypal.de", "paypal.me"], "domainPattern": null, "channel": {"kind": "email", "address": "phishing@paypal.com"}, "confidence": "verified", "source": "https://www.paypal.com/us/security/report-fraud", "quote": "To report a phishing email or other questionable messages, forward the entire email to phishing@paypal.com and delete it from your inbox.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "dpf", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('dhl', 'DHL Group', NULL, '{"kind": "email", "address": "phishing@dhl.com"}', 'verified', 'https://www.dhl.com/de-de/home/fusszeile/betrugserkennung.html', 'Bitte melden Sie alles Verdächtige an unsere spezielle Anti-Abuse-Mailbox bei phishing@dhl.com und befolgen Sie die nachfolgenden Hinweise.', 1796515200000, 'migration', 'eu', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('dhl.com', 'dhl'), ('dhl.de', 'dhl'), ('deutschepost.de', 'dhl'), ('dpdhl.com', 'dhl'), ('dhl.co.uk', 'dhl');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (2, 'dhl', 'migration', 'researched by hand', NULL, '{"id": "dhl", "name": "DHL Group", "domains": ["deutschepost.de", "dhl.co.uk", "dhl.com", "dhl.de", "dpdhl.com"], "domainPattern": null, "channel": {"kind": "email", "address": "phishing@dhl.com"}, "confidence": "verified", "source": "https://www.dhl.com/de-de/home/fusszeile/betrugserkennung.html", "quote": "Bitte melden Sie alles Verdächtige an unsere spezielle Anti-Abuse-Mailbox bei phishing@dhl.com und befolgen Sie die nachfolgenden Hinweise.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "eu", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('apple', 'Apple', NULL, '{"kind": "email", "address": "reportphishing@apple.com"}', 'verified', 'https://support.apple.com/en-us/102568', 'If you receive a suspicious email that looks like it''s supposed to be from Apple, please forward it to reportphishing@apple.com.', 1796515200000, 'migration', 'dpf', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('apple.com', 'apple'), ('icloud.com', 'apple');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (3, 'apple', 'migration', 'researched by hand', NULL, '{"id": "apple", "name": "Apple", "domains": ["apple.com", "icloud.com"], "domainPattern": null, "channel": {"kind": "email", "address": "reportphishing@apple.com"}, "confidence": "verified", "source": "https://support.apple.com/en-us/102568", "quote": "If you receive a suspicious email that looks like it''s supposed to be from Apple, please forward it to reportphishing@apple.com.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "dpf", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('netflix', 'Netflix', NULL, '{"kind": "email", "address": "phishing@netflix.com"}', 'verified', 'https://help.netflix.com/en/node/65674', 'Send a copy of the phone number, link to the website, or app pretending to be from Netflix in an email to phishing@netflix.com.', 1796515200000, 'migration', 'dpf', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('netflix.com', 'netflix');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (4, 'netflix', 'migration', 'researched by hand', NULL, '{"id": "netflix", "name": "Netflix", "domains": ["netflix.com"], "domainPattern": null, "channel": {"kind": "email", "address": "phishing@netflix.com"}, "confidence": "verified", "source": "https://help.netflix.com/en/node/65674", "quote": "Send a copy of the phone number, link to the website, or app pretending to be from Netflix in an email to phishing@netflix.com.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "dpf", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('meta', 'Meta (Facebook, Instagram, WhatsApp)', NULL, '{"kind": "email", "address": "phish@fb.com"}', 'reported', 'https://www.facebook.com/help/434918221794966', 'Report suspected phishing emails to phish@fb.com and your email provider.', 1796515200000, 'migration', 'dpf', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('facebook.com', 'meta'), ('instagram.com', 'meta'), ('whatsapp.com', 'meta'), ('meta.com', 'meta'), ('fb.com', 'meta'), ('messenger.com', 'meta');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (5, 'meta', 'migration', 'researched by hand', NULL, '{"id": "meta", "name": "Meta (Facebook, Instagram, WhatsApp)", "domains": ["facebook.com", "fb.com", "instagram.com", "messenger.com", "meta.com", "whatsapp.com"], "domainPattern": null, "channel": {"kind": "email", "address": "phish@fb.com"}, "confidence": "reported", "source": "https://www.facebook.com/help/434918221794966", "quote": "Report suspected phishing emails to phish@fb.com and your email provider.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "dpf", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('amazon', 'Amazon', NULL, '{"kind": "email", "address": "reportascam@amazon.com"}', 'reported', 'https://www.amazon.com/gp/help/customer/display.html?nodeId=G4YFYCCNUSENA23B', 'If you received a suspicious communication claiming to be from Amazon and you don''t have an account with us, report it at reportascam@amazon.com.', 1796515200000, 'migration', 'dpf', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('amazon.com', 'amazon'), ('amazon.de', 'amazon'), ('amazon.co.uk', 'amazon'), ('amazon.fr', 'amazon'), ('amazon.it', 'amazon'), ('amazon.es', 'amazon'), ('amazon.nl', 'amazon');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (6, 'amazon', 'migration', 'researched by hand', NULL, '{"id": "amazon", "name": "Amazon", "domains": ["amazon.co.uk", "amazon.com", "amazon.de", "amazon.es", "amazon.fr", "amazon.it", "amazon.nl"], "domainPattern": null, "channel": {"kind": "email", "address": "reportascam@amazon.com"}, "confidence": "reported", "source": "https://www.amazon.com/gp/help/customer/display.html?nodeId=G4YFYCCNUSENA23B", "quote": "If you received a suspicious communication claiming to be from Amazon and you don''t have an account with us, report it at reportascam@amazon.com.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "dpf", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('microsoft', 'Microsoft', NULL, '{"kind": "form", "url": "https://www.microsoft.com/en-us/wdsi/support/report-unsafe-site-guest", "maxUrls": 100}', 'verified', 'https://www.microsoft.com/en-us/wdsi/support/report-unsafe-site-guest', 'Specify up to 100 URLs, using one line for each URL.', 1796515200000, 'migration', 'dpf', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('microsoft.com', 'microsoft'), ('live.com', 'microsoft'), ('outlook.com', 'microsoft'), ('office.com', 'microsoft'), ('microsoftonline.com', 'microsoft'), ('office365.com', 'microsoft'), ('hotmail.com', 'microsoft');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (7, 'microsoft', 'migration', 'researched by hand', NULL, '{"id": "microsoft", "name": "Microsoft", "domains": ["hotmail.com", "live.com", "microsoft.com", "microsoftonline.com", "office.com", "office365.com", "outlook.com"], "domainPattern": null, "channel": {"kind": "form", "url": "https://www.microsoft.com/en-us/wdsi/support/report-unsafe-site-guest", "maxUrls": 100}, "confidence": "verified", "source": "https://www.microsoft.com/en-us/wdsi/support/report-unsafe-site-guest", "quote": "Specify up to 100 URLs, using one line for each URL.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "dpf", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('sparkassen', 'Sparkassen-Finanzgruppe (S-CERT)', '^(sparkasse|kreissparkasse|stadtsparkasse|ksk)-[a-z0-9-]+\.de$', '{"kind": "email", "address": "warnung@sparkasse.de"}', 'verified', 'https://www.sparkasse.de/service/infocenter/s-cert.html', 'Sollten Sie selbst eine verdächtige Nachricht erhalten haben, leiten Sie diese einfach an warnung@sparkasse.de zur Bewertung weiter.', 1796515200000, 'migration', 'eu', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('sparkasse.de', 'sparkassen');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (8, 'sparkassen', 'migration', 'researched by hand', NULL, '{"id": "sparkassen", "name": "Sparkassen-Finanzgruppe (S-CERT)", "domains": ["sparkasse.de"], "domainPattern": "^(sparkasse|kreissparkasse|stadtsparkasse|ksk)-[a-z0-9-]+\\.de$", "channel": {"kind": "email", "address": "warnung@sparkasse.de"}, "confidence": "verified", "source": "https://www.sparkasse.de/service/infocenter/s-cert.html", "quote": "Sollten Sie selbst eine verdächtige Nachricht erhalten haben, leiten Sie diese einfach an warnung@sparkasse.de zur Bewertung weiter.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "eu", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('volksbanken', 'Volksbanken Raiffeisenbanken', '^(volksbank|vr-?bank|raiffeisenbank|volksbank-raiffeisenbank)[a-z0-9-]*\.de$', '{"kind": "none", "advice": "Each Volksbank Raiffeisenbank is independent and publishes no central mailbox; discovery looks for the member bank''s own."}', 'verified', 'https://www.vb-rb.de/service/sicherheit/phishing-meldungen.html', 'Sollten Sie auf gefälschte Werbeanzeigen stoßen, nehmen Sie bitte umgehend Kontakt mit Ihrer meine Volksbank Raiffeisenbank eG auf.', 1796515200000, 'migration', 'eu', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('vr.de', 'volksbanken');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (9, 'volksbanken', 'migration', 'researched by hand', NULL, '{"id": "volksbanken", "name": "Volksbanken Raiffeisenbanken", "domains": ["vr.de"], "domainPattern": "^(volksbank|vr-?bank|raiffeisenbank|volksbank-raiffeisenbank)[a-z0-9-]*\\.de$", "channel": {"kind": "none", "advice": "Each Volksbank Raiffeisenbank is independent and publishes no central mailbox; discovery looks for the member bank''s own."}, "confidence": "verified", "source": "https://www.vb-rb.de/service/sicherheit/phishing-meldungen.html", "quote": "Sollten Sie auf gefälschte Werbeanzeigen stoßen, nehmen Sie bitte umgehend Kontakt mit Ihrer meine Volksbank Raiffeisenbank eG auf.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "eu", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('ing-de', 'ING Deutschland', NULL, '{"kind": "email", "address": "betrug@ing.de"}', 'verified', 'https://www.ing.de/hilfe/notfall/', 'Leiten Sie uns die E-Mail bitte als Anhang weiter an betrug@ing.de.', 1796515200000, 'migration', 'eu', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('ing.de', 'ing-de');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (10, 'ing-de', 'migration', 'researched by hand', NULL, '{"id": "ing-de", "name": "ING Deutschland", "domains": ["ing.de"], "domainPattern": null, "channel": {"kind": "email", "address": "betrug@ing.de"}, "confidence": "verified", "source": "https://www.ing.de/hilfe/notfall/", "quote": "Leiten Sie uns die E-Mail bitte als Anhang weiter an betrug@ing.de.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "eu", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('dkb', 'DKB', NULL, '{"kind": "email", "address": "phishingverdacht@dkb.de"}', 'verified', 'https://www.dkb.de/fragen-antworten/wie-melde-ich-eine-phishing-mail-oder-eine-verdaechtige-sms', 'Leite die Nachricht als Anhang an phishingverdacht@dkb.de weiter. Anschließend kannst du sie löschen.', 1796515200000, 'migration', 'eu', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('dkb.de', 'dkb');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (11, 'dkb', 'migration', 'researched by hand', NULL, '{"id": "dkb", "name": "DKB", "domains": ["dkb.de"], "domainPattern": null, "channel": {"kind": "email", "address": "phishingverdacht@dkb.de"}, "confidence": "verified", "source": "https://www.dkb.de/fragen-antworten/wie-melde-ich-eine-phishing-mail-oder-eine-verdaechtige-sms", "quote": "Leite die Nachricht als Anhang an phishingverdacht@dkb.de weiter. Anschließend kannst du sie löschen.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "eu", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('commerzbank', 'Commerzbank', NULL, '{"kind": "none", "advice": "Commerzbank publishes only hotlines for phishing, no mailbox."}', 'reported', 'https://www.commerzbank.de/hilfe/sicherheit-onlinebanking/phishing/', 'Kundenhotline Privatkunden: 069 5 8000 8000', 1796515200000, 'migration', 'eu', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('commerzbank.de', 'commerzbank'), ('commerzbank.com', 'commerzbank');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (12, 'commerzbank', 'migration', 'researched by hand', NULL, '{"id": "commerzbank", "name": "Commerzbank", "domains": ["commerzbank.com", "commerzbank.de"], "domainPattern": null, "channel": {"kind": "none", "advice": "Commerzbank publishes only hotlines for phishing, no mailbox."}, "confidence": "reported", "source": "https://www.commerzbank.de/hilfe/sicherheit-onlinebanking/phishing/", "quote": "Kundenhotline Privatkunden: 069 5 8000 8000", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "eu", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('n26', 'N26', NULL, '{"kind": "email", "address": "support@n26.com"}', 'verified', 'https://support.n26.com/en-eu/security/account-protection/what-is-phishing', 'If it''s different, copy it and send an email to support@n26.com to report it immediately.', 1796515200000, 'migration', 'eu', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('n26.com', 'n26');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (13, 'n26', 'migration', 'researched by hand', NULL, '{"id": "n26", "name": "N26", "domains": ["n26.com"], "domainPattern": null, "channel": {"kind": "email", "address": "support@n26.com"}, "confidence": "verified", "source": "https://support.n26.com/en-eu/security/account-protection/what-is-phishing", "quote": "If it''s different, copy it and send an email to support@n26.com to report it immediately.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "eu", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('deutsche-bank', 'Deutsche Bank', NULL, '{"kind": "email", "address": "security.db@db.com"}', 'verified', 'https://www.deutsche-bank.de/pk/service-und-kontakt/services/fragen-antworten/online-banking/was-soll-ich-tun-wenn-ich-eine-phishing-e-mail-erhalten-habe.html', 'Gerne können Sie sie vorher zur Kenntnis an security.db@db.com weiterleiten oder uns unter 0800 8128128 anrufen.', 1796515200000, 'migration', 'eu', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('deutsche-bank.de', 'deutsche-bank'), ('db.com', 'deutsche-bank');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (14, 'deutsche-bank', 'migration', 'researched by hand', NULL, '{"id": "deutsche-bank", "name": "Deutsche Bank", "domains": ["db.com", "deutsche-bank.de"], "domainPattern": null, "channel": {"kind": "email", "address": "security.db@db.com"}, "confidence": "verified", "source": "https://www.deutsche-bank.de/pk/service-und-kontakt/services/fragen-antworten/online-banking/was-soll-ich-tun-wenn-ich-eine-phishing-e-mail-erhalten-habe.html", "quote": "Gerne können Sie sie vorher zur Kenntnis an security.db@db.com weiterleiten oder uns unter 0800 8128128 anrufen.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "eu", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('postbank', 'Postbank', NULL, '{"kind": "email", "address": "missbrauch@postbank.de"}', 'verified', 'https://www.postbank.de/themenwelten/wissen-leben/betrugsmaschen/phishing-mails-erkennen.html', 'Unsere E-Mail-Adresse für diese Fälle lautet missbrauch@postbank.de.', 1796515200000, 'migration', 'eu', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('postbank.de', 'postbank');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (15, 'postbank', 'migration', 'researched by hand', NULL, '{"id": "postbank", "name": "Postbank", "domains": ["postbank.de"], "domainPattern": null, "channel": {"kind": "email", "address": "missbrauch@postbank.de"}, "confidence": "verified", "source": "https://www.postbank.de/themenwelten/wissen-leben/betrugsmaschen/phishing-mails-erkennen.html", "quote": "Unsere E-Mail-Adresse für diese Fälle lautet missbrauch@postbank.de.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "eu", "enabled": true}', 1796515200000);
--> statement-breakpoint
INSERT INTO `brand_owners` (`id`, `name`, `domain_pattern`, `channel`, `confidence`, `source`, `quote`, `checked_at`, `added_by`, `transfer_basis`, `enabled`) VALUES ('telekom', 'Deutsche Telekom', NULL, '{"kind": "email", "address": "abuse@telekom.de"}', 'reported', 'https://www.telekom.com/en/about-us/data-privacy-and-security/fighting-fraud-and-spies/abuse', 'For reporting misuse of Deutsche Telekom services or for assistance with stolen passwords or devices infected with malware.', 1796515200000, 'migration', 'eu', 1);
--> statement-breakpoint
INSERT INTO `brand_owner_domains` (`domain`, `owner_id`) VALUES ('telekom.de', 'telekom'), ('telekom.com', 'telekom'), ('t-online.de', 'telekom');
--> statement-breakpoint
INSERT INTO `brand_owner_changes` (`id`, `owner_id`, `actor`, `reason`, `before`, `after`, `created_at`) VALUES (16, 'telekom', 'migration', 'researched by hand', NULL, '{"id": "telekom", "name": "Deutsche Telekom", "domains": ["t-online.de", "telekom.com", "telekom.de"], "domainPattern": null, "channel": {"kind": "email", "address": "abuse@telekom.de"}, "confidence": "reported", "source": "https://www.telekom.com/en/about-us/data-privacy-and-security/fighting-fraud-and-spies/abuse", "quote": "For reporting misuse of Deutsche Telekom services or for assistance with stolen passwords or devices infected with malware.", "checkedAt": "2026-12-06T00:00:00.000Z", "addedBy": "migration", "transferBasis": "eu", "enabled": true}', 1796515200000);
