import { expect, test } from "bun:test";

import { applyMigration, databaseBefore } from "../db/migration_test_helpers";

const MIGRATION = "0043_campaign_mail_member_keys";

test("0043 names every member of each case a campaign mail named, and leaves other routes alone", () => {
	const database = databaseBefore(MIGRATION);
	database.exec(`
		INSERT INTO submissions (id, kind, data, dedupe_key, status, created_at, updated_at) VALUES
			(11, 'website', '{}', 'a', 'reported', 1, 1), (12, 'website', '{}', 'b', 'reported', 1, 1), (13, 'website', '{}', 'c', 'reported', 1, 1);
		INSERT INTO campaigns (id) VALUES (5);
		INSERT INTO abuse_reports (id, submission_id, tracking_token_hash, request_payload_hash, allegation_category, description) VALUES
			(101, 11, 't1', 'h', 'phishing', 'd'), (102, 11, 't2', 'h', 'phishing', 'd'), (103, 12, 't3', 'h', 'phishing', 'd'), (104, 13, 't4', 'h', 'phishing', 'd');
		INSERT INTO abuse_reports (id, campaign_id, tracking_token_hash, request_payload_hash, allegation_category, description) VALUES (200, 5, 't5', 'h', 'phishing', 'referral');
		INSERT INTO campaign_members (submission_id, report_id, campaign_id) VALUES (11, 101, 5), (11, 102, 5), (12, 103, 5), (13, 104, 5);
		INSERT INTO abuse_targets (id, report_id, ordinal, original_input, original_inputs, normalized_target, target_type, observed_urls) VALUES (300, 200, 0, 'campaign:5', '[]', 'campaign:5', 'campaign', '[]'), (301, 101, 0, 'a', '[]', 'a', 'domain', '[]');
		INSERT INTO abuse_provider_routes (id, report_id, target_id, route_key, provider_registry_key, provider_display_name, route_type, resolver_provenance, resolution_snapshot, status) VALUES
			(400, 200, 300, 'authority:by-zcb:1', 'authority:by-zcb', 'ZCB', 'email', '{}', '{"referralMailKind":"complaint","submissionIds":["11","12"],"approvalDraft":{"subject":"s"}}', 'acknowledged'),
			(401, 101, 301, 'email:abuse@x', 'email:x', 'X', 'email', '{}', '{"other":1}', 'submitted');
	`);
	applyMigration(database, MIGRATION);

	const rows = database.query("SELECT CAST(id AS TEXT) AS id, resolution_snapshot FROM abuse_provider_routes ORDER BY id").all() as Array<{ id: string; resolution_snapshot: string }>;
	const complaint = JSON.parse(rows[0]!.resolution_snapshot);
	expect(complaint.submissionIds).toBeUndefined();
	expect([...complaint.memberKeys].sort()).toEqual(["11:101", "11:102", "12:103"]);
	expect(complaint).toMatchObject({ referralMailKind: "complaint", approvalDraft: { subject: "s" } });
	expect(JSON.parse(rows[1]!.resolution_snapshot)).toEqual({ other: 1 });
});
