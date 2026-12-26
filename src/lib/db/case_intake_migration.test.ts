import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";

import { AbuseRepository } from "../abuse/repository";
import { getDb, resetDatabaseForTesting } from "./index";
import { applyMigration, databaseBefore } from "./migration_test_helpers";
import { useTemporaryDatabase } from "./test_helpers";

const migration = "0050_case_intake";
const { fileName } = useTemporaryDatabase();

test("the app can reopen a persisted 0049 draft and its correspondence repeatedly without replaying the upgrade", async () => {
	const old = databaseBefore(migration);
	try {
		old.exec(`
			INSERT INTO submissions (id, kind, data, dedupe_key, status) VALUES (10, 'website', '{}', 'website', 'reported');
			INSERT INTO abuse_reports (id, submission_id, tracking_token_hash, request_payload_hash, allegation_category, description)
				VALUES (11, 10, 'token-hash', 'body-hash', 'phishing', 'A case');
			INSERT INTO abuse_targets (id, report_id, ordinal, original_input, original_inputs, normalized_target, target_type)
				VALUES (12, 11, 0, 'example.test', '[]', 'example.test', 'domain');
			INSERT INTO abuse_provider_routes (id, report_id, target_id, route_key, provider_registry_key, provider_display_name, route_type,
				resolver_provenance, resolution_snapshot, status)
				VALUES (13, 11, 12, 'mail', 'registrar', 'Registrar', 'email', '{}', '{"approvalDraft":{"body":"reviewed"}}', 'awaiting_approval');
			INSERT INTO abuse_mail_messages (id, report_id, route_id, direction, kind, status, text_body, occurred_at)
				VALUES (14, 11, 13, 'inbound', 'reply', 'received', 'Please clarify', 42);
		`);
		writeFileSync(fileName, old.serialize());
	} finally {
		old.close();
	}

	for (let start = 1; start <= 2; start++) {
		const db = await getDb();
		expect(await AbuseRepository.getRoute(13n)).toMatchObject({
			reportId: 11n, draftRevision: 0, status: "awaiting_approval", resolutionSnapshot: { approvalDraft: { body: "reviewed" } },
		});
		expect(await AbuseRepository.listMailForReport(11n)).toMatchObject([{ routeId: 13n, textBody: "Please clarify" }]);
		expect(db.$client.query("PRAGMA foreign_key_check").all()).toEqual([]);
		await resetDatabaseForTesting();
	}
});

test("retiring the old token preserves every other report field, relationship and unique idempotency key", () => {
	const db = databaseBefore(migration);
	try {
		db.exec(`
			PRAGMA foreign_keys = ON;
			INSERT INTO submissions (id, kind, data, dedupe_key, status) VALUES (10, 'email', '{}', 'mail', 'reported');
			INSERT INTO campaigns (id) VALUES (20);
			INSERT INTO abuse_reports (id, submission_id, campaign_id, tracking_token_hash, idempotency_key, request_payload_hash, allegation_category, description)
				VALUES (11, 10, NULL, 'old-token-a', 'case-a', 'hash', 'phishing', 'Email'),
					(12, NULL, 20, 'old-token-b', 'case-b', 'hash-c', 'phishing', 'Campaign'),
					(13, NULL, NULL, 'old-token-c', NULL, 'hash-u', 'phishing', 'Standalone');
			INSERT INTO jobs (id, job_type, report_id, next_attempt_at) VALUES (21, 'resolve_report', 11, 0);
			INSERT INTO abuse_events (id, report_id, job_id, event_type) VALUES (22, 11, 21, 'job.queued');
		`);
		const relationships = () => db.query(`
			SELECT m.name, f."table", f."from", f."to", f.on_delete, f.on_update
			FROM sqlite_master m, pragma_foreign_key_list(m.name) f
			WHERE m.type = 'table' AND (m.name = 'abuse_reports' OR f."table" = 'abuse_reports')
			ORDER BY m.name, f."from"
		`).all();
		const references = relationships();
		expect(references.length).toBeGreaterThan(2);
		// A cached statement can retain the result column names from before ALTER TABLE.
		const before = db.prepare("SELECT * FROM abuse_reports ORDER BY id").all() as Record<string, unknown>[];
		for (const report of before) delete report.tracking_token_hash;
		applyMigration(db, migration);
		expect(db.prepare("SELECT * FROM abuse_reports ORDER BY id").all()).toEqual(before);
		expect(relationships()).toEqual(references);
		expect(db.query("SELECT report_id, job_id FROM abuse_events").all()).toEqual([{ report_id: 11n, job_id: 21n }]);
		expect(() => db.exec("UPDATE abuse_reports SET idempotency_key = 'case-a' WHERE id = 13")).toThrow("UNIQUE");
		expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
		expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
	} finally {
		db.close();
	}
});

test("intake upgrading from 0049 preserves report history and keeps each input attached to its own case", () => {
	const db = databaseBefore(migration);
	try {
		db.exec(`
			INSERT INTO submissions (id, kind, data, dedupe_key, status) VALUES
				(1, 'email', '{"kind":"email"}', 'one', 'reported'),
				(2, 'website', '{"kind":"website"}', 'two', 'reported'),
				(3, 'website', '{"kind":"website"}', 'three', 'queued');
			INSERT INTO abuse_reports (id, submission_id, tracking_token_hash, request_payload_hash, allegation_category, description)
				VALUES (10, 1, 'token-hash', 'body-hash', 'phishing', 'Original submission');
			INSERT INTO jobs (id, job_type, report_id, next_attempt_at) VALUES (11, 'resolve_report', 10, 1);
			INSERT INTO abuse_events (id, report_id, job_id, event_type) VALUES (12, 10, 11, 'job.queued');
		`);
		applyMigration(db, migration);
		db.exec("PRAGMA foreign_keys = ON");
		expect(db.query(`
			SELECT submissions.id, abuse_reports.description, jobs.job_type, abuse_events.event_type
			FROM submissions JOIN abuse_reports ON abuse_reports.submission_id = submissions.id
				JOIN jobs ON jobs.report_id = abuse_reports.id
				JOIN abuse_events ON abuse_events.job_id = jobs.id
		`).all()).toEqual([{ id: 1n, description: "Original submission", job_type: "resolve_report", event_type: "job.queued" }]);
		db.exec(`
			INSERT INTO email_inputs (submission_id, sha256, size) VALUES (1, 'hash', 25);
			INSERT INTO mail_ingest_items (mailbox, uid_validity, uid, item_index, submission_id)
				VALUES ('inbox', 9, 23, 1, 1), ('inbox', 9, 23, 2, 1), ('inbox', 10, 23, 1, 1);
			INSERT INTO website_receipts (id, submission_id, requested_url, visit_submission_id, resolved_url, instructions)
				VALUES ('receipt', 2, 'https://example.test/other', 3, 'https://example.test/target', '{"analysis":"Review the footer"}');
		`);
		expect(() => db.exec("INSERT INTO mail_ingest_items (mailbox, uid_validity, uid, item_index, submission_id) VALUES ('inbox', 9, 23, 1, 1)")).toThrow("UNIQUE");
		expect(() => db.exec("INSERT INTO email_inputs (submission_id, sha256, size) VALUES (1, 'different', 28)")).toThrow("UNIQUE");
		db.exec("DELETE FROM submissions WHERE id = 3");
		expect(db.query("SELECT submission_id, requested_url, visit_submission_id, resolved_url, instructions FROM website_receipts").all()).toEqual([
			{
				submission_id: 2n, requested_url: "https://example.test/other", visit_submission_id: null,
				resolved_url: "https://example.test/target", instructions: '{"analysis":"Review the footer"}',
			},
		]);
		db.exec("DELETE FROM submissions WHERE id IN (1, 2)");
		for (const table of ["email_inputs", "mail_ingest_items", "website_receipts"]) {
			expect(db.query(`SELECT * FROM ${table}`).all()).toEqual([]);
		}
		expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
	} finally {
		db.close();
	}
});

test("the upgrade pauses only pending filings without a saved document or message ID", () => {
	const db = databaseBefore(migration);
	try {
		db.exec(`
			INSERT INTO campaigns (id) VALUES (20);
			INSERT INTO mjp_submissions (id, campaign_id, authority_id, authority_name, kind, subject, status, message_uuid)
				VALUES (21, 20, 'a', 'Authority', 'complaint', 'Queued', 'queued', NULL),
					(22, 20, 'a', 'Authority', 'complaint', 'Preparing', 'sending', NULL),
					(23, 20, 'a', 'Authority', 'complaint', 'Awaiting receipt', 'sending', 'pending-id'),
					(24, 20, 'a', 'Authority', 'supplement', 'Filed', 'sent', 'sent-id');
		`);
		applyMigration(db, migration);
		db.exec("PRAGMA foreign_keys = ON");
		expect(db.query("SELECT status, message_uuid FROM mjp_submissions ORDER BY id").all()).toEqual([
			{ status: "paused", message_uuid: null },
			{ status: "paused", message_uuid: null },
			{ status: "sending", message_uuid: "pending-id" },
			{ status: "sent", message_uuid: "sent-id" },
		]);
		expect(db.query("SELECT id FROM mjp_submissions WHERE approved_filing IS NOT NULL OR dispatch_token IS NOT NULL").all()).toEqual([]);
		expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
	} finally {
		db.close();
	}
});

test("a case can have only one active ownership review per site while keeping its earlier decisions", () => {
	const db = databaseBefore(migration);
	try {
		db.exec("INSERT INTO submissions (id, kind, data, dedupe_key, status) VALUES (10, 'website', '{}', 'website', 'reported')");
		applyMigration(db, migration);
		db.exec("PRAGMA foreign_keys = ON");
		const insert = db.query("INSERT INTO ownership_reviews (id, submission_id, site, status, evidence, attempts, reason, held_at, updated_at) VALUES (?, 10, 'example.test', ?, '{}', 0, 'pending', 0, 0)");
		insert.run(31, "cleared");
		insert.run(32, "checking");
		expect(() => insert.run(33, "operator")).toThrow("UNIQUE");
		expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
	} finally {
		db.close();
	}
});

test("the upgrade never subscribes an existing case, and revocation removes pending messages without resetting the request budget", () => {
	const db = databaseBefore(migration);
	try {
		db.exec(`
			INSERT INTO submissions (id, kind, data, dedupe_key, status)
				VALUES (1, 'email', '{"kind":"email","email":{"to":"user@example.test"}}', 'one', 'reported');
		`);
		applyMigration(db, migration);
		db.exec("PRAGMA foreign_keys = ON");
		expect(db.query("SELECT * FROM case_subscriptions").all()).toEqual([]);
		db.exec(`
			INSERT INTO notification_requests (id, submission_id, email_hash, source_hash, requested_at)
				VALUES (2, 1, 'email-hash', 'source-hash', 10);
			INSERT INTO case_subscriptions (id, submission_id, email, locale, requested_at, expires_at)
				VALUES (3, 1, 'user@example.test', 'en', 10, 100);
			INSERT INTO case_notifications (id, subscription_id, kind, created_at, due_at, confirm_hash)
				VALUES (4, 3, 'confirm', 10, 10, 'confirmation');
		`);
		expect(() => db.exec("INSERT INTO case_subscriptions (id, submission_id, email, locale, requested_at, expires_at) VALUES (5, 1, 'user@example.test', 'de', 12, 102)")).toThrow("UNIQUE");
		db.exec("DELETE FROM case_subscriptions WHERE id = 3");
		expect(db.query("SELECT * FROM case_notifications").all()).toEqual([]);
		expect(db.query("SELECT id FROM notification_requests").all()).toEqual([{ id: 2n }]);
		db.exec("DELETE FROM submissions WHERE id = 1");
		expect(db.query("SELECT * FROM notification_requests").all()).toEqual([]);
		expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
	} finally {
		db.close();
	}
});
