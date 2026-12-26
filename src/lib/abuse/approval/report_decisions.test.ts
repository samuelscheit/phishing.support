import { afterAll, beforeAll, expect, test } from "bun:test";

import { POST } from "@/app/api/operator/malware-proof/[reportId]/route";
import { reportCaseSite } from "../../campaign/test_sites";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { recordSiteCheck } from "../../liveness/repository";
import { validateAbuseReportRequest } from "../contracts";
import { websiteReportSubject } from "../persistence/reports";
import { RetractedSiteError } from "../persistence/retraction";
import { AbuseRepository } from "../repository";
import { retractSubmission } from "../retraction/retract";
import { checkMalwareProof, ensureMalwareProofChecks, listMalwareProofHolds } from "./malware_proof";

useTemporaryDatabase();

const password = "operator-decision-test";
const previous = process.env.OPERATOR_PASSWORD;
beforeAll(() => { process.env.OPERATOR_PASSWORD = password; });
afterAll(() => {
	if (previous === undefined) delete process.env.OPERATOR_PASSWORD;
	else process.env.OPERATOR_PASSWORD = previous;
});

const proof = {
	payload: { payloads: [{ sha256: "a".repeat(64), url: "https://cdn.release-case.org/sample.zip" }], heldAt: new Date().toISOString(), checkCount: 0 },
	nextAttemptAt: new Date(),
};

async function report(id: bigint, host: string, phase: "held" | "ready" | "investigating") {
	const url = `https://${host}/`;
	await SubmissionsEntity.create({
		id,
		kind: "website",
		data: { kind: "website", website: { url } },
		dedupeKey: `case-${id}`,
		status: "reported",
	});
	const request = await validateAbuseReportRequest({
		targets: [host],
		allegationCategory: "malware",
		description: "An observed download.",
		observedUrls: [{ target: host, urls: [url] }],
	});
	return (await AbuseRepository.createReport({
		request,
		reporter: {},
		submissionId: id,
		subject: websiteReportSubject(url),
		...(phase === "held" ? { malwareProofHold: proof } : {}),
		...(phase === "investigating" ? { investigation: { payload: { pageUrl: url } } } : {}),
	})).reportId;
}

function decide(reportId: bigint, action: "bypass" | "dismiss", justification?: unknown) {
	const request = new Request(`https://example.test/api/operator/malware-proof/${reportId}`, {
		method: "POST",
		headers: { authorization: `Basic ${Buffer.from("operator:" + password).toString("base64")}` },
		body: JSON.stringify({ action, justification }),
	});
	return POST(request, { params: Promise.resolve({ reportId: String(reportId) }) });
}

test("a bypass stores the operator's justification once and rejects invalid input before the decision", async () => {
	const held = await report(115n, "cdn.release-case.org", "held");
	for (const invalid of [true, null, "x".repeat(2_001)]) {
		expect((await decide(held, "bypass", invalid)).status).toBe(400);
	}
	const approval = () => decide(held, "bypass", "  Confirmed by the incident response team.  ");
	const replies = await Promise.all([approval(), approval()]);
	expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
	const audit = (await AbuseRepository.listEvents(held)).filter((event) => event.eventType === "report.malware_proof_bypassed");
	expect(audit).toMatchObject([{ data: { reason: "operator_bypass", justification: "Confirmed by the incident response team." } }]);
	expect((await AbuseRepository.listQueuedJobsForReport(held)).map((item) => item.jobType)).toEqual(["resolve_report"]);
	expect((await AbuseRepository.getReport(held))?.description).toBe("An observed download.");
});

test("the operator can distinguish an active proof check from a hold needing manual attention", async () => {
	const held = await report(100n, "cdn.release-case.org", "held");
	const pending = { reportId: String(held), nextCheckAt: proof.nextAttemptAt.toISOString() };
	expect(await listMalwareProofHolds()).toMatchObject([pending]);
	const job = (await AbuseRepository.claimNextJob("checking", 60_000, { jobTypes: ["check_malware_proof"] }))!;
	expect(await listMalwareProofHolds()).toMatchObject([{ ...pending, checking: true }]);
	await AbuseRepository.completeJob(job.id, job.leaseOwner);
	const [manual] = await listMalwareProofHolds();
	expect(manual?.reportId).toBe(String(held));
	expect(manual?.nextCheckAt).toBeUndefined();
	expect(manual?.checking).toBeUndefined();
});

test("the final bypass decision rechecks site availability even if the hold was actionable moments earlier", async () => {
	const reportId = await report(117n, "cdn.release-case.org", "held");
	expect(await listMalwareProofHolds()).toHaveLength(1);
	const [target] = await AbuseRepository.listTargets(reportId);
	const url = target!.observedUrls[0]!;
	await recordSiteCheck({ reportId, targetId: target!.id }, {
		url, state: "removed", httpStatus: 404, finalUrl: url, resolvedAddresses: [],
		hosting: null, domainStatuses: [], pageFingerprints: null, detail: "Page removed", checkedAt: new Date(),
	});
	await expect(AbuseRepository.releaseMalwareProofReport({ reportId, mode: "bypassed" })).rejects.toThrow("no longer available");
	expect(await listMalwareProofHolds()).toEqual([]);
	expect((await decide(reportId, "bypass")).status).toBe(409);
	expect((await AbuseRepository.listQueuedJobsForReport(reportId)).map((item) => item.jobType)).toEqual(["check_malware_proof"]);
});

test("releasing a duplicate hold links the operator to the surviving report without a second dispatch", async () => {
	const held = await report(101n, "cdn.release-case.org", "held");
	const survivor = await report(102n, "www.release-case.org", "ready");
	const response = await decide(held, "bypass", "Reviewed the capture.");
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ ok: true, outcome: "superseded", reportId: String(survivor), href: "/submissions/102" });
	expect(await AbuseRepository.listQueuedJobsForReport(held)).toEqual([]);
	expect((await AbuseRepository.listQueuedJobsForReport(survivor)).map((job) => job.jobType)).toEqual(["resolve_report"]);
	expect(await AbuseRepository.listJoinedCaseLinks(survivor)).toEqual([{ reportId: survivor, submissionId: 101n, role: "primary" }]);
	const audit = (await AbuseRepository.listEvents(held)).filter((event) => event.eventType === "report.malware_proof_superseded");
	expect(audit).toMatchObject([{ data: { mode: "bypassed", supersededByReportId: String(survivor), justification: "Reviewed the capture." } }]);
});

test("a scanner distinguishes merging into a survivor from another decision winning the race", async () => {
	const held = await report(106n, "cdn.release-case.org", "held");
	const survivor = await report(107n, "www.release-case.org", "ready");
	const job = (await AbuseRepository.latestJobByDedupeKey(`malware-proof:${held}`))!;
	const scan = () => checkMalwareProof({ reportId: held, jobId: job.id, payload: job.payload }, {
		lookupPayload: async () => [{ provider: "virustotal", state: "known", verdict: "malicious" }],
	});
	const results = await Promise.all([scan(), scan()]);
	expect(results).toContainEqual({ outcome: "superseded", reportId: survivor, submissionId: 107n, released: false });
	expect(results).toContainEqual({ outcome: "stale", released: false });
	expect((await AbuseRepository.listQueuedJobsForReport(survivor)).map((item) => item.jobType)).toEqual(["resolve_report"]);
	expect(await AbuseRepository.listQueuedJobsForReport(held)).toEqual([]);
});

test("competing hold and release decisions finish one investigation exactly once", async () => {
	const reportId = await report(103n, "cdn.release-case.org", "investigating");
	const evidence = [{ filename: "findings.txt", mimeType: "text/plain", buffer: Buffer.from("evidence") }];
	const findings = ["Recorded one finding."];
	const [hold, release] = await Promise.all([
		AbuseRepository.holdInvestigatedReportForMalwareProof({ reportId, findings, evidence, hold: proof.payload, nextAttemptAt: proof.nextAttemptAt }),
		AbuseRepository.releaseInvestigatedReport({ reportId, findings, evidence }),
	]);
	expect(hold).toEqual({ outcome: "held", reportId });
	expect(release).toEqual({ outcome: "stale" });
	expect((await AbuseRepository.getReport(reportId))?.description).toBe("An observed download.\nRecorded one finding.");
	expect((await AbuseRepository.listArtifacts(reportId, ["user_evidence_original"])).map((item) => item.name)).toEqual(["findings.txt"]);
	expect((await AbuseRepository.listQueuedJobsForReport(reportId)).map((job) => job.jobType)).toEqual(["check_malware_proof"]);
});

test("a resumed review of an already withdrawn case cannot create or join a report even without a site-wide block", async () => {
	const url = "https://cdn.release-case.org/";
	const original = await report(104n, "cdn.release-case.org", "ready");
	await retractSubmission({ submissionId: 104n, reason: "Insufficient evidence for this case.", notLegitimate: true });
	await expect(reportCaseSite(104n, "https://other-review-case.org/")).rejects.toBeInstanceOf(RetractedSiteError);
	const next = await report(105n, "www.release-case.org", "ready");
	await expect(reportCaseSite(104n, url)).rejects.toBeInstanceOf(RetractedSiteError);
	expect(await AbuseRepository.listJoinedCaseLinks(next)).toEqual([]);
	expect((await AbuseRepository.listReportsForSubmission(104n)).map(({ id, status }) => ({ id, status }))).toEqual([
		{ id: original, status: "canceled" },
	]);
});

test("a batch of report histories keeps joined cases attached to the right report without duplicate links", async () => {
	const one = await report(110n, "www.release-case.org", "ready");
	const two = await report(111n, "www.other-review-case.org", "ready");
	await report(112n, "cdn.other-review-case.org", "ready");
	await report(113n, "cdn.release-case.org", "ready");
	await report(114n, "unrelated-report.org", "ready");
	expect(await AbuseRepository.listJoinedCaseLinks([one, two, one])).toEqual([
		{ reportId: two, submissionId: 112n, role: "primary" },
		{ reportId: one, submissionId: 113n, role: "primary" },
	]);
	expect(await AbuseRepository.listJoinedCaseLinks([])).toEqual([]);
	const links = await AbuseRepository.listJoinedReportLinksForSubmission([113n, 112n, 113n]);
	expect(links).toMatchObject([
		{ report: { id: two, submissionId: 111n }, submissionId: 112n, role: "primary" },
		{ report: { id: one, submissionId: 110n }, submissionId: 113n, role: "primary" },
	]);
	expect(await AbuseRepository.listJoinedReportLinksForSubmission([])).toEqual([]);
});

test("taken-down held malware reports are not re-queued by ensureMalwareProofChecks and return stale without auto-release", async () => {
	const removedId = await report(120n, "removed-hold.org", "held");
	const suspendedId = await report(121n, "suspended-hold.org", "held");

	for (const [reportId, state] of [
		[removedId, "removed"],
		[suspendedId, "domain_suspended"],
	] as const) {
		const [target] = await AbuseRepository.listTargets(reportId);
		const url = target!.observedUrls[0]!;
		await recordSiteCheck({ reportId, targetId: target!.id }, {
			url,
			state,
			httpStatus: state === "removed" ? 404 : null,
			finalUrl: state === "removed" ? url : null,
			resolvedAddresses: [],
			hosting: null,
			domainStatuses: state === "domain_suspended" ? ["client hold"] : [],
			pageFingerprints: null,
			detail: state,
			checkedAt: new Date(),
		});

		// Simulate the previously queued check job finishing before a worker restart.
		const initialJob = (await AbuseRepository.latestJobByDedupeKey(`malware-proof:${reportId}`))!;
		await AbuseRepository.discardQueuedJob(`malware-proof:${reportId}`);
		await ensureMalwareProofChecks(new Date());
		expect(await AbuseRepository.listQueuedJobsForReport(reportId)).toEqual([]);

		// Even if an in-flight or stale check runs and finds a malicious verdict, it must not release or queue resolve_report.
		let lookups = 0;
		const checkResult = await checkMalwareProof(
			{ reportId, jobId: initialJob.id, payload: initialJob.payload },
			{
				lookupPayload: async () => {
					lookups += 1;
					return [{ provider: "virustotal", state: "known", verdict: "malicious" }];
				},
			},
		);
		expect(checkResult).toEqual({ outcome: "stale", released: false });
		expect(lookups).toBe(0);

		// Transaction-level guard: TOCTOU race when scanner already finished before takedown.
		expect(await AbuseRepository.releaseMalwareProofReport({ reportId, mode: "verified" })).toEqual({ outcome: "stale" });
		expect(
			await AbuseRepository.recordMalwareProofCheckAndReschedule({
				reportId,
				jobId: initialJob.id,
				updatedPayloads: [],
				heldAt: proof.payload.heldAt,
				checkedAt: new Date(),
				nextCheckCount: 1,
				maxPollAgeMs: 86_400_000,
				nextDelayMs: () => 60_000,
			}),
		).toBeFalse();

		expect((await AbuseRepository.getReport(reportId))?.status).toBe("awaiting_malware_proof");
		expect(await AbuseRepository.listQueuedJobsForReport(reportId)).toEqual([]);
	}

	// Retry upgrade on a taken-down held derived report must also refuse to auto-release.
	const derivedHost = "removed-derived-hold.org";
	const derivedUrl = `https://${derivedHost}/payload.zip`;
	await SubmissionsEntity.create({
		id: 128n,
		kind: "website",
		data: { kind: "website", website: { url: derivedUrl } },
		dedupeKey: "case-128",
		status: "reported",
	});
	const derivedHoldRequest = await validateAbuseReportRequest({
		targets: [derivedHost],
		allegationCategory: "malware",
		description: "Held payload host.",
		observedUrls: [{ target: derivedHost, urls: [derivedUrl] }],
		idempotencyKey: `payload-host:128:${derivedHost}`,
	});
	const { reportId: derivedHoldId } = await AbuseRepository.createReport({
		request: derivedHoldRequest,
		reporter: {},
		submissionId: 128n,
		subject: websiteReportSubject(derivedUrl),
		malwareProofHold: proof,
	});
	const [derivedTarget] = await AbuseRepository.listTargets(derivedHoldId);
	await recordSiteCheck({ reportId: derivedHoldId, targetId: derivedTarget!.id }, {
		url: derivedUrl,
		state: "removed",
		httpStatus: 404,
		finalUrl: derivedUrl,
		resolvedAddresses: [],
		hosting: null,
		domainStatuses: [],
		pageFingerprints: null,
		detail: "Page removed",
		checkedAt: new Date(),
	});
	const upgradeAttempt = await AbuseRepository.createReport({
		request: derivedHoldRequest,
		reporter: {},
		submissionId: 128n,
		subject: websiteReportSubject(derivedUrl),
	});
	expect(upgradeAttempt).toEqual({ reportId: derivedHoldId, created: false });
	expect((await AbuseRepository.getReport(derivedHoldId))?.status).toBe("awaiting_malware_proof");
	expect(await AbuseRepository.listQueuedJobsForReport(derivedHoldId)).toEqual([]);
});

test("invalid and failed submissions held awaiting malware proof are not re-queued or auto-released, while available reported submissions still release", async () => {
	const invalidReportId = await report(122n, "invalid-hold.org", "held");
	const failedReportId = await report(123n, "failed-hold.org", "held");
	const controlReportId = await report(124n, "valid-hold.org", "held");

	await SubmissionsEntity.update(122n, { status: "invalid" });
	await SubmissionsEntity.update(123n, { status: "failed" });

	for (const reportId of [invalidReportId, failedReportId]) {
		const initialJob = (await AbuseRepository.latestJobByDedupeKey(`malware-proof:${reportId}`))!;
		await AbuseRepository.discardQueuedJob(`malware-proof:${reportId}`);
		await ensureMalwareProofChecks(new Date());
		expect(await AbuseRepository.listQueuedJobsForReport(reportId)).toEqual([]);

		let lookups = 0;
		const result = await checkMalwareProof(
			{ reportId, jobId: initialJob.id, payload: initialJob.payload },
			{
				lookupPayload: async () => {
					lookups += 1;
					return [{ provider: "virustotal", state: "known", verdict: "malicious" }];
				},
			},
		);
		expect(result).toEqual({ outcome: "stale", released: false });
		expect(lookups).toBe(0);
		expect(await AbuseRepository.releaseMalwareProofReport({ reportId, mode: "verified" })).toEqual({ outcome: "stale" });
		expect(
			await AbuseRepository.recordMalwareProofCheckAndReschedule({
				reportId,
				jobId: initialJob.id,
				updatedPayloads: [],
				heldAt: proof.payload.heldAt,
				checkedAt: new Date(),
				nextCheckCount: 1,
				maxPollAgeMs: 86_400_000,
				nextDelayMs: () => 60_000,
			}),
		).toBeFalse();
		expect((await AbuseRepository.getReport(reportId))?.status).toBe("awaiting_malware_proof");
		expect(await AbuseRepository.listQueuedJobsForReport(reportId)).toEqual([]);
	}

	// Control: an available reported submission is re-queued by ensureMalwareProofChecks and auto-releases on malicious verdict.
	await AbuseRepository.discardQueuedJob(`malware-proof:${controlReportId}`);
	await ensureMalwareProofChecks(new Date());
	const controlQueued = await AbuseRepository.listQueuedJobsForReport(controlReportId);
	expect(controlQueued.map((job) => job.jobType)).toEqual(["check_malware_proof"]);
	const controlJob = (await AbuseRepository.latestJobByDedupeKey(`malware-proof:${controlReportId}`))!;
	const controlResult = await checkMalwareProof(
		{ reportId: controlReportId, jobId: controlJob.id, payload: controlJob.payload },
		{ lookupPayload: async () => [{ provider: "virustotal", state: "known", verdict: "malicious" }] },
	);
	expect(controlResult).toEqual({ outcome: "released", reportId: controlReportId, released: true });
	expect((await AbuseRepository.getReport(controlReportId))?.status).toBe("accepted");
	expect((await AbuseRepository.listQueuedJobsForReport(controlReportId)).map((job) => job.jobType)).toEqual(["resolve_report"]);
});

test("releasing a held primary unkeyed report does not supersede into its own submission's keyed derived report, while another submission's standing report still supersedes", async () => {
	const primaryHeld = await report(125n, "same-host.org", "held");
	const derivedRequest = await validateAbuseReportRequest({
		targets: ["same-host.org"],
		allegationCategory: "malware",
		description: "Derived data drop on the same host.",
		observedUrls: [{ target: "same-host.org", urls: ["https://same-host.org/drop"] }],
		idempotencyKey: "data-drop:125:same-host.org",
	});
	const derivedCreated = await AbuseRepository.createReport({
		request: derivedRequest,
		reporter: {},
		submissionId: 125n,
		subject: websiteReportSubject("https://same-host.org/drop"),
	});
	expect(derivedCreated.created).toBeTrue();
	expect((await AbuseRepository.getReport(derivedCreated.reportId))?.status).toBe("accepted");

	const releaseResult = await AbuseRepository.releaseMalwareProofReport({ reportId: primaryHeld, mode: "verified" });
	expect(releaseResult).toEqual({ outcome: "released", reportId: primaryHeld });
	const primaryAfter = await AbuseRepository.getReport(primaryHeld);
	expect(primaryAfter?.status).toBe("accepted");
	expect(primaryAfter?.idempotencyKey).toBeNull();
	expect((await AbuseRepository.listQueuedJobsForReport(primaryHeld)).map((job) => job.jobType)).toEqual(["resolve_report"]);

	// Control: another submission's standing report on the same host still supersedes normally.
	const otherHeld = await report(126n, "other-shared-host.org", "held");
	await SubmissionsEntity.create({
		id: 127n,
		kind: "website",
		data: { kind: "website", website: { url: "https://other-shared-host.org/" } },
		dedupeKey: "case-127",
		status: "reported",
	});
	const otherStandingRequest = await validateAbuseReportRequest({
		targets: ["other-shared-host.org"],
		allegationCategory: "malware",
		description: "Another submission's standing derived report.",
		observedUrls: [{ target: "other-shared-host.org", urls: ["https://other-shared-host.org/drop"] }],
		idempotencyKey: "data-drop:127:other-shared-host.org",
	});
	const otherStanding = await AbuseRepository.createReport({
		request: otherStandingRequest,
		reporter: {},
		submissionId: 127n,
		subject: websiteReportSubject("https://other-shared-host.org/drop"),
	});
	expect(await AbuseRepository.releaseMalwareProofReport({ reportId: otherHeld, mode: "verified" })).toEqual({
		outcome: "superseded",
		reportId: otherStanding.reportId,
		submissionId: 127n,
	});
});
