import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import { getDb, resetDatabaseForTesting } from "../db";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { validateAbuseReportRequest, type ValidatedAbuseReportRequest } from "./contracts";
import { sendAbuseEmailRoute } from "./mail/send";
import { AbuseRepository, aggregateReportStatus } from "./repository";
import { AbuseInputError } from "./security/security";
import { abuseArtifacts, jobs, abuseMailMessages } from "./schema";
import { sha256Hex } from "../util/hash";

useTemporaryDatabase();

const environmentNames = [
	"SMTP_FROM",
	"REPLY_DOMAIN",
] as const;
const originalEnvironment = Object.fromEntries(environmentNames.map((name) => [name, process.env[name]]));

beforeEach(() => {
	process.env.SMTP_FROM = "Phishing Support <support@phishing.support>";
	process.env.REPLY_DOMAIN = "phishing.support";
});

afterAll(() => {
	for (const name of environmentNames) {
		const value = originalEnvironment[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

const reportPayload = {
	targets: ["example.com"],
	allegationCategory: "phishing" as const,
	reporterName: "Test Reporter",
	reporterContactEmail: "reporter@example.org",
	description: "A credential-harvesting page impersonates the protected brand.",
	observedUrls: [{ target: "example.com", urls: ["https://login.example.com/collect"] }],
	legalBrandUrl: "https://brand.example.com/",
};

/** The report payload about another host: the public API files one report per host while it is open. */
const aboutHost = (host: string) => ({ targets: [host], observedUrls: [{ target: host, urls: [`https://login.${host}/collect`] }] });

async function createPublicReport(overrides: Record<string, unknown> = {}) {
	const request = await validateAbuseReportRequest({ ...reportPayload, ...overrides });
	return AbuseRepository.createReport({
		request,
		reporter: { reporterIp: "8.8.8.8", reporterCountry: "US", reporterHeaders: { "user-agent": "abuse-integration-test" } },
	});
}

async function createEmailRoute() {
	const created = await createPublicReport();
	const [target] = await AbuseRepository.listTargets(created.reportId);
	if (!target) throw new Error("Test report did not create its target.");
	const route = await AbuseRepository.upsertResolvedRoute(target.id, {
		routeKey: "email:abuse@provider.example",
		providerRegistryKey: "email:provider.example",
		providerDisplayName: "Provider Abuse Desk",
		routeType: "email",
		verifiedEmail: "abuse@provider.example",
		resolverProvenance: { source: "test_explicit_abuse_contact" },
		resolutionSnapshot: { source: "test" },
		status: "verified",
	});
	return { ...created, target, route };
}

async function beginEmailDelivery() {
	const context = await createEmailRoute();
	const execution = await AbuseRepository.beginEmailDelivery({
		routeId: context.route.id,
		providerPayload: { adapter: "generic_email_v1", target: context.target.normalizedTarget },
		correlationKey: `email:${context.route.id.toString()}`,
	});
	if (!execution) throw new Error("Test email route could not be claimed.");
	return { ...context, run: execution.run };
}

describe("abuse persistence boundary", () => {
	test("migrates, reopens cleanly, and links reports only to their owning submission", async () => {
		const db = await getDb();
		const client = (db as unknown as { $client: Database }).$client;
		const expectedTables = [
			"abuse_reports",
			"abuse_targets",
			"abuse_provider_routes",
			"abuse_provider_runs",
			"abuse_artifacts",
			"abuse_mail_messages",
			"jobs",
			"abuse_events",
			"abuse_locks",
		];
		const tables = client.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
		expect(tables.map((row) => row.name)).toEqual(expect.arrayContaining(expectedTables));
		for (const table of expectedTables) {
			const foreignKeys = client.query(`PRAGMA foreign_key_list(${table})`).all() as Array<{ table: string; from: string }>;
			// The worker's `jobs` table is the abuse system's own queue.
			const outside = foreignKeys.filter((foreignKey) => !foreignKey.table.startsWith("abuse_") && foreignKey.table !== "jobs");
			// A report is owned by a submission, or, as a criminal referral, by a campaign.
			expect(outside.map((foreignKey) => `${foreignKey.from}->${foreignKey.table}`).sort(), table).toEqual(table === "abuse_reports" ? ["campaign_id->campaigns", "submission_id->submissions"] : []);
		}

		await resetDatabaseForTesting();
		const reopened = await getDb();
		const reopenedClient = (reopened as unknown as { $client: Database }).$client;
		expect(reopenedClient.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'abuse_reports'").all()).toHaveLength(1);
	});

	test("an immutable report request can be replayed without a tracking secret and queues only one resolution", async () => {
		const first = await createPublicReport({ idempotencyKey: "abuse-idempotency-key-001" });
		const second = await createPublicReport({ idempotencyKey: "abuse-idempotency-key-001" });
		expect(first.created).toBeTrue();
		expect(second).toEqual({ reportId: first.reportId, created: false });
		expect((await AbuseRepository.listQueuedJobsForReport(first.reportId)).map((job) => job.jobType)).toEqual(["resolve_report"]);

		await expect(createPublicReport({
			idempotencyKey: "abuse-idempotency-key-001",
			description: "This is a materially different allegation.",
		})).rejects.toThrow("already used for a different report");

		const report = await AbuseRepository.getReport(first.reportId);
		expect(report).toMatchObject({ status: "accepted", id: first.reportId });
		expect(await AbuseRepository.listTargets(first.reportId)).toMatchObject([{ normalizedTarget: "example.com" }]);
	});

	test("a worker that lost its claim cannot create or take credit for an existing report", async () => {
		const submissionId = await SubmissionsEntity.create({
			id: 700n, kind: "email", data: { kind: "email" }, dedupeKey: "lease-guard", status: "running",
		});
		const params = { submissionId, request: await validateAbuseReportRequest(reportPayload), reporter: {} };
		const stale = () => AbuseRepository.createReport({ ...params, assertCurrent: () => { throw new Error("Claim expired"); } });
		await expect(stale()).rejects.toThrow("Claim expired");
		expect(await AbuseRepository.listReportsForSubmission(submissionId)).toEqual([]);
		const { reportId } = await AbuseRepository.createReport(params);
		await expect(stale()).rejects.toThrow("Claim expired");
		expect((await AbuseRepository.listReportsForSubmission(submissionId)).map((row) => row.id)).toEqual([reportId]);
		expect((await AbuseRepository.listQueuedJobsForReport(reportId)).map((job) => job.jobType)).toEqual(["resolve_report"]);
	});

	test("retains repeated bytes as independent immutable artifact occurrences", async () => {
		const first = await createPublicReport();
		const bytes = Buffer.from("same evidence bytes retained twice");
		const firstArtifact = await AbuseRepository.saveArtifact({
			reportId: first.reportId,
			name: "original.png",
			kind: "user_evidence_original",
			mimeType: "image/png",
			buffer: bytes,
		});
		const derivativeArtifact = await AbuseRepository.saveArtifact({
			reportId: first.reportId,
			name: "provider.jpg",
			kind: "provider_evidence_derivative",
			mimeType: "image/jpeg",
			buffer: bytes,
		});
		expect(firstArtifact).not.toBe(derivativeArtifact);
		expect((await AbuseRepository.listArtifacts(first.reportId)).filter((artifact) => artifact.sha256 === sha256Hex(bytes))).toHaveLength(2);
	});

	test("refuses reports targeting Phishing Support itself at the persistence boundary", async () => {
		const fakeRequest = (targets: ValidatedAbuseReportRequest["targets"]): ValidatedAbuseReportRequest => ({
			originalRequest: {},
			targets,
			allegationCategory: "phishing",
			description: "Self-report attempt.",
			observedUrls: [],
			evidence: [],
			requestPayloadHash: sha256Hex(JSON.stringify(targets)),
		});

		await expect(AbuseRepository.createReport({
			request: fakeRequest([{ ordinal: 0, originalInput: "phishing.support", originalInputs: ["phishing.support"], normalizedTarget: "phishing.support", targetType: "domain", observedUrls: [] }]),
			reporter: {},
		})).rejects.toThrow(AbuseInputError);

		await expect(AbuseRepository.createReport({
			request: fakeRequest([{ ordinal: 0, originalInput: "mail.phishing.support", originalInputs: ["mail.phishing.support"], normalizedTarget: "mail.phishing.support", targetType: "domain", observedUrls: [] }]),
			reporter: {},
		})).rejects.toThrow(AbuseInputError);

		await expect(AbuseRepository.createReport({
			request: fakeRequest([{ ordinal: 0, originalInput: "support@phishing.support", originalInputs: ["support@phishing.support"], normalizedTarget: "support@phishing.support", targetType: "email", observedUrls: [] }]),
			reporter: {},
		})).rejects.toThrow(AbuseInputError);

		await expect(AbuseRepository.createReport({
			request: fakeRequest([{ ordinal: 0, originalInput: "example.com", originalInputs: ["example.com"], normalizedTarget: "example.com", targetType: "domain", observedUrls: ["https://phishing.support/abuse-reporting"] }]),
			reporter: {},
		})).rejects.toThrow(AbuseInputError);
	});
});

describe("abuse email lifecycle", () => {
	test("persists canonical MIME, attachments, and a pending correspondence record before invoking SMTP", async () => {
		const { reportId, route, run } = await beginEmailDelivery();
		let observedBeforeSmtp = false;
		const result = await sendAbuseEmailRoute({
			reportId,
			routeId: route.id,
			runId: run.id,
			recipient: "abuse@provider.example",
			subject: "Automated abuse report",
			body: "Please investigate this phishing target.",
			attachments: [{ filename: "evidence.txt", mimeType: "text/plain", content: Buffer.from("evidence") }],
			correlationKey: run.correlationKey,
			transport: {
				sendMail: async ({ raw, envelope }) => {
					const outbound = await AbuseRepository.getOutboundMailForRun(run.id);
					const artifacts = await AbuseRepository.listArtifacts(reportId);
					expect(outbound).toMatchObject({ status: "pending", direction: "outbound", routeId: route.id, runId: run.id });
					expect(artifacts.map((artifact) => artifact.kind)).toEqual(expect.arrayContaining(["outbound_mail_mime", "outbound_mail_attachment"]));
					expect(raw.toString()).toContain("Please investigate this phishing target.");
					expect(envelope).toEqual({ from: "support@phishing.support", to: ["abuse@provider.example"] });
					observedBeforeSmtp = true;
					return { messageId: "smtp-accepted-1" };
				},
			},
		});
		expect(observedBeforeSmtp).toBeTrue();
		expect(result.status).toBe("sent");
		expect(await AbuseRepository.settleEmailDelivery({ runId: run.id, expectedRunStatus: "starting", expectedRouteStatus: "running", outcome: "sent" })).toBeTrue();
		expect(await AbuseRepository.getRoute(route.id)).toMatchObject({ status: "awaiting_provider_reply" });
		expect(await AbuseRepository.getProviderRun(run.id)).toMatchObject({ executionStatus: "delivered" });
	});

	test("treats an explicit SMTP rejection as known delivery failure but fails closed after an ambiguous transport error", async () => {
		const rejected = await beginEmailDelivery();
		const rejection = Object.assign(new Error("recipient rejected"), { responseCode: 550 });
		const rejectedResult = await sendAbuseEmailRoute({
			reportId: rejected.reportId,
			routeId: rejected.route.id,
			runId: rejected.run.id,
			recipient: "abuse@provider.example",
			subject: "Rejected report",
			body: "Report body",
			correlationKey: rejected.run.correlationKey,
			transport: { sendMail: async () => { throw rejection; } },
		});
		expect(rejectedResult).toMatchObject({ status: "failed", error: "recipient rejected" });
		expect(await AbuseRepository.settleEmailDelivery({
			runId: rejected.run.id,
			expectedRunStatus: "starting",
			expectedRouteStatus: "running",
			outcome: "failed",
			failureReason: rejectedResult.error,
		})).toBeTrue();
		expect(await AbuseRepository.getRoute(rejected.route.id)).toMatchObject({ status: "delivery_failed" });

		const ambiguous = await beginEmailDelivery();
		const ambiguousResult = await sendAbuseEmailRoute({
			reportId: ambiguous.reportId,
			routeId: ambiguous.route.id,
			runId: ambiguous.run.id,
			recipient: "abuse@provider.example",
			subject: "Ambiguous report",
			body: "Report body",
			correlationKey: ambiguous.run.correlationKey,
			transport: { sendMail: async () => { throw new Error("connection dropped after DATA"); } },
		});
		expect(ambiguousResult).toMatchObject({ status: "unknown_external_state" });
		expect(await AbuseRepository.getProviderRun(ambiguous.run.id)).toMatchObject({ executionStatus: "starting" });
	});

	test("never converts a post-SMTP persistence failure into a retryable pre-SMTP failure", async () => {
		const context = await beginEmailDelivery();
		const originalSettlement = AbuseRepository.settleOutboundMail;
		(AbuseRepository as unknown as { settleOutboundMail: typeof AbuseRepository.settleOutboundMail }).settleOutboundMail = async (params) => {
			if (params.status === "sent") throw new Error("local write unavailable after SMTP acceptance");
			return originalSettlement(params);
		};
		try {
			const result = await sendAbuseEmailRoute({
				reportId: context.reportId,
				routeId: context.route.id,
				runId: context.run.id,
				recipient: "abuse@provider.example",
				subject: "Post-SMTP persistence test",
				body: "Report body",
				correlationKey: context.run.correlationKey,
				transport: { sendMail: async () => ({ messageId: "smtp-accepted-before-local-failure" }) },
			});
			expect(result).toMatchObject({ status: "unknown_external_state" });
			expect(result.error).toContain("SMTP accepted the message");
		} finally {
			(AbuseRepository as unknown as { settleOutboundMail: typeof AbuseRepository.settleOutboundMail }).settleOutboundMail = originalSettlement;
		}
	});

	test("settles a correlated bounce atomically and refuses a late sent settlement", async () => {
		const context = await beginEmailDelivery();
		let inboundMessageId: bigint | undefined;
		const result = await sendAbuseEmailRoute({
			reportId: context.reportId,
			routeId: context.route.id,
			runId: context.run.id,
			recipient: "abuse@provider.example",
			subject: "Bounce race report",
			body: "Report body",
			correlationKey: context.run.correlationKey,
			transport: {
				sendMail: async () => {
					const outbound = await AbuseRepository.getOutboundMailForRun(context.run.id);
					if (!outbound?.messageId) throw new Error("Outbound MIME was not persisted before SMTP.");
					const inbound = await AbuseRepository.persistInboundMailWithArtifacts({
						reportId: context.reportId,
						routeId: context.route.id,
						kind: "bounce",
						fromAddress: "mailer-daemon@provider.example",
						toAddresses: [outbound.replyAddress!],
						subject: "Delivery Status Notification",
						messageId: "<bounce-race@provider.example>",
						inReplyTo: outbound.messageId,
						references: [outbound.messageId],
						mailbox: "INBOX",
						uidValidity: 1,
						uid: 1,
						rawMime: { name: "bounce-race.eml", buffer: Buffer.from("bounce") },
						attachments: [],
					});
					inboundMessageId = inbound.id;
					expect(await AbuseRepository.settleCorrelatedEmailBounce({ inboundMessageId: inbound.id, retry: true, retryAfterMs: 0 })).toMatchObject({ settled: true, runId: context.run.id });
					return { messageId: "smtp-accepted-before-bounce" };
				},
			},
		});
		expect(inboundMessageId).toBeDefined();
		expect(result.status).toBe("sent");
		expect(await AbuseRepository.settleEmailDelivery({ runId: context.run.id, expectedRunStatus: "starting", expectedRouteStatus: "running", outcome: "sent" })).toBeFalse();
		expect(await AbuseRepository.getProviderRun(context.run.id)).toMatchObject({ executionStatus: "failed" });
		expect(await AbuseRepository.getRoute(context.route.id)).toMatchObject({ status: "delivery_failed" });
		const db = await getDb();
		const retryJobs = db.select().from(jobs).all().filter((job) => job.routeId === context.route.id && job.jobType === "send_email" && job.status === "queued");
		expect(retryJobs).toHaveLength(1);
		const outbound = await AbuseRepository.getOutboundMailForRun(context.run.id);
		expect(outbound).toMatchObject({ status: "failed" });
	});
});

test("aggregate status shows work in progress first, and a delivered route is never hidden by another failure", () => {
	expect(aggregateReportStatus([])).toBe("no_route");
	expect(aggregateReportStatus(["no_route"])).toBe("no_route");
	expect(aggregateReportStatus(["no_route", "insufficient_evidence"])).toBe("insufficient_evidence");
	expect(aggregateReportStatus(["submitted", "acknowledged"])).toBe("submitted");
	// A target without any route is not a failed delivery.
	expect(aggregateReportStatus(["submitted", "no_route"])).toBe("submitted");
	expect(aggregateReportStatus(["submitted", "unknown_external_state"])).toBe("partially_submitted");
	expect(aggregateReportStatus(["submitted", "provider_rejected", "failed"])).toBe("partially_submitted");
	expect(aggregateReportStatus(["needs_human", "submitted"])).toBe("partially_submitted");
	expect(aggregateReportStatus(["awaiting_provider_reply", "submitted"])).toBe("waiting_provider");
	expect(aggregateReportStatus(["awaiting_provider_reply", "unknown_external_state"])).toBe("partially_submitted");
	expect(aggregateReportStatus(["needs_human", "failed"])).toBe("needs_human");
	expect(aggregateReportStatus(["unknown_external_state", "provider_rejected"])).toBe("failed");
	expect(aggregateReportStatus(["submitted", "running"])).toBe("running");
	expect(aggregateReportStatus(["submitted", "queued"])).toBe("queued");
	expect(aggregateReportStatus(["submitted", "verified"])).toBe("verifying");
	expect(aggregateReportStatus(["submitted", "resolving"])).toBe("resolving");
});
