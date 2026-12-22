import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { and, eq } from "drizzle-orm";

import { getDb } from "../../db";
import { generateId } from "../../db/ids";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { siteChecks, type SiteCheckState } from "../../liveness/schema";
import { CampaignRepository } from "../../campaign/repository";
import { reportExfiltrationBackend } from "../../exfiltration/reporting";
import type { ExfiltrationBackend } from "../../exfiltration/types";
import { reportPaymentOnramp } from "../../payment_onramps/reporting";
import type { PaymentOnrampDrop } from "../../payment_onramps/types";
import { decideSiblingVisit, type WebsiteCase } from "../../website/visit_queue/collect";
import { buildXPostReportRequest } from "../../x_ads/reporting";
import { validateAbuseReportRequest } from "../contracts";
import { checkMalwareProof } from "../approval/malware_proof";
import { linkedHostRequest } from "../linked_host_report";
import { AbuseRepository } from "../repository";
import { retractSubmission } from "../retraction/retract";
import { abuseReportCases, abuseReports, jobs } from "../schema";
import {
	listGroupHostUrls,
	openReportsOfGroups,
	REOPENABLE_TAKEDOWN_STATES,
	REPORT_JOIN_WINDOW_MS,
	reportSubjectForRequest,
	siteGroupReport,
	websiteReportSubject,
} from "./reports";

useTemporaryDatabase();

const originalSecret = process.env.ABUSE_TRACKING_TOKEN_SECRET;
beforeAll(() => {
	process.env.ABUSE_TRACKING_TOKEN_SECRET = "unified-report-dedupe-test-secret-32b!";
});
afterAll(() => {
	if (originalSecret === undefined) delete process.env.ABUSE_TRACKING_TOKEN_SECRET;
	else process.env.ABUSE_TRACKING_TOKEN_SECRET = originalSecret;
});

async function makeSubmission(id: bigint, url: string) {
	await SubmissionsEntity.create({
		id,
		kind: "website",
		data: { kind: "website", website: { url } },
		dedupeKey: `dedupe-test-${id.toString()}`,
		status: "reported",
	});
}

async function createPrimaryWebsiteReport(submissionId: bigint, url: string) {
	const host = new URL(url).hostname;
	const request = await validateAbuseReportRequest({
		targets: [host],
		allegationCategory: "phishing",
		description: `Confirmed phishing on ${url}.`,
		observedUrls: [{ target: host, urls: [url] }],
	});
	return AbuseRepository.createReport({
		request,
		reporter: {},
		submissionId,
		subject: websiteReportSubject(url),
	});
}

async function insertSiteCheck(reportId: bigint, state: SiteCheckState, checkedAt = new Date()) {
	const [target] = await AbuseRepository.listTargets(reportId);
	(await getDb()).insert(siteChecks).values({
		id: generateId(),
		reportId,
		targetId: target!.id,
		url: target!.observedUrls[0] ?? `https://${target!.normalizedTarget}/`,
		state,
		checkedAt,
	}).run();
}

describe("unified cross-kind site-group & target deduplication", () => {
	test("deduplicates across primary website, payload-host, data-drop, exfil, redirector, and forged-validator reports in the same site group", async () => {
		await makeSubmission(1001n, "https://lure-a.cc/");
		await makeSubmission(1002n, "https://www.shared-infra.cc/login");
		await makeSubmission(1003n, "https://lure-b.cc/");
		await makeSubmission(1004n, "https://lure-c.cc/");
		await makeSubmission(1005n, "https://lure-d.cc/");
		await makeSubmission(1006n, "https://lure-e.cc/");

		// 1. First report enters as a derived `payload-host` WITHOUT an explicit `subject`
		//    (verifying `reportSubjectForRequest` default deduplication too).
		const payloadReq = linkedHostRequest({
			submissionId: 1001n,
			kind: "payload-host",
			allegationCategory: "malware",
			url: "https://cdn.shared-infra.cc/drop.pkg",
			description: "Malware payload host.",
			originalRequest: { kind: "malware_payload_host" },
			evidenceName: "malware-payload-evidence.json",
		});
		const first = await AbuseRepository.createReport({ request: payloadReq, reporter: {}, submissionId: 1001n });
		expect(first.created).toBe(true);
		expect(first.joined).toBeUndefined();

		// 2. Primary website report on a sibling subdomain joins the open payload-host report.
		const primary = await createPrimaryWebsiteReport(1002n, "https://www.shared-infra.cc/login");
		expect(primary).toMatchObject({ reportId: first.reportId, created: false, joined: { submissionId: 1001n } });

		// 3. Exfil collector on another subdomain joins the same open report.
		const exfilBackend: ExfiltrationBackend = {
			kind: "domain",
			key: "domain:api.shared-infra.cc",
			endpointUrl: "https://api.shared-infra.cc/collect",
			hostname: "api.shared-infra.cc",
			method: "POST",
			matchedCanaries: ["password"],
			request: { timestamp: "2026-12-22T00:00:00.000Z", method: "POST", url: "https://api.shared-infra.cc/collect" },
		};
		const exfil = await reportExfiltrationBackend({
			submissionId: 1003n,
			sourceReportId: 10n,
			backend: exfilBackend,
			pageUrl: "https://lure-b.cc/",
			observedAt: new Date("2026-12-22T00:00:00Z"),
			reporter: {},
		});
		expect(exfil).toMatchObject({ reportId: first.reportId, created: false, joined: { submissionId: 1001n } });

		// 4. Data-drop on another subdomain joins the same open report.
		const dropReq = linkedHostRequest({
			submissionId: 1004n,
			kind: "data-drop",
			allegationCategory: "malware",
			url: "https://c2.shared-infra.cc/upload",
			description: "Malware C2 drop.",
			originalRequest: { kind: "malware_data_drop" },
			evidenceName: "malware-data-drop-evidence.json",
		});
		const drop = await AbuseRepository.createReport({ request: dropReq, reporter: {}, submissionId: 1004n });
		expect(drop).toMatchObject({ reportId: first.reportId, created: false, joined: { submissionId: 1001n } });

		// 5. Redirector on another subdomain joins the same open report.
		const redirReq = linkedHostRequest({
			submissionId: 1005n,
			kind: "redirector",
			allegationCategory: "phishing",
			url: "https://go.shared-infra.cc/r",
			description: "Redirector forwarding to phishing.",
			originalRequest: { kind: "phishing_redirector" },
			evidenceName: "redirector-evidence.json",
		});
		const redir = await AbuseRepository.createReport({
			request: redirReq,
			reporter: {},
			submissionId: 1005n,
			subject: reportSubjectForRequest(redirReq),
		});
		expect(redir).toMatchObject({ reportId: first.reportId, created: false, joined: { submissionId: 1001n } });

		// 6. Forged regulator validator on another subdomain joins the same open report.
		const validatorReq = linkedHostRequest({
			submissionId: 1006n,
			kind: "forged-regulator-validator",
			allegationCategory: "impersonation",
			url: "https://verify.shared-infra.cc/",
			description: "Forged regulator validator.",
			originalRequest: { kind: "license_impersonation_verification" },
			evidenceName: "license-verification.json",
		});
		const validator = await AbuseRepository.createReport({
			request: validatorReq,
			reporter: {},
			submissionId: 1006n,
			subject: reportSubjectForRequest(validatorReq),
		});
		expect(validator).toMatchObject({ reportId: first.reportId, created: false, joined: { submissionId: 1001n } });
	});

	test("deduplicates sibling redirector subdomains across submissions", async () => {
		await makeSubmission(1101n, "https://a.rotator-dedupe.cc/go");
		await makeSubmission(1102n, "https://b.rotator-dedupe.cc/go");

		const req1 = linkedHostRequest({
			submissionId: 1101n,
			kind: "redirector",
			allegationCategory: "phishing",
			url: "https://a.rotator-dedupe.cc/go",
			description: "Redirector A.",
			originalRequest: { kind: "phishing_redirector" },
			evidenceName: "redirector-evidence.json",
		});
		const req2 = linkedHostRequest({
			submissionId: 1102n,
			kind: "redirector",
			allegationCategory: "phishing",
			url: "https://b.rotator-dedupe.cc/go",
			description: "Redirector B.",
			originalRequest: { kind: "phishing_redirector" },
			evidenceName: "redirector-evidence.json",
		});
		const r1 = await AbuseRepository.createReport({ request: req1, reporter: {}, submissionId: 1101n, subject: reportSubjectForRequest(req1) });
		const r2 = await AbuseRepository.createReport({ request: req2, reporter: {}, submissionId: 1102n, subject: reportSubjectForRequest(req2) });
		expect(r1.created).toBe(true);
		expect(r2).toMatchObject({ reportId: r1.reportId, created: false, joined: { submissionId: 1101n } });
	});

	test("deduplicates payment-onramp reports by merchant/API key across submissions while keeping distinct merchants and X posts separate", async () => {
		await makeSubmission(1201n, "https://casino-1.cc/");
		await makeSubmission(1202n, "https://casino-2.cc/");
		await makeSubmission(1203n, "https://casino-3.cc/");

		const banxaDrop: PaymentOnrampDrop = {
			provider: "banxa",
			key: "banxa:or2",
			targetId: "or2",
			merchantId: "or2",
			endpointUrl: "https://or2.banxa.com/?coinType=BTC",
			hostname: "or2.banxa.com",
			walletAddresses: ["bc1qtest123"],
			observedAt: "2026-12-22T00:00:00Z",
		};
		const otherBanxaDrop: PaymentOnrampDrop = {
			...banxaDrop,
			key: "banxa:other99",
			targetId: "other99",
			merchantId: "other99",
			endpointUrl: "https://other99.banxa.com/?coinType=ETH",
			hostname: "other99.banxa.com",
		};

		const first = await reportPaymentOnramp({
			submissionId: 1201n,
			sourceReportId: 50n,
			drop: banxaDrop,
			pageUrl: "https://casino-1.cc/",
			observedAt: new Date("2026-12-22T00:00:00Z"),
			reporter: {},
		});
		const replay = await reportPaymentOnramp({
			submissionId: 1201n,
			sourceReportId: 50n,
			drop: banxaDrop,
			pageUrl: "https://casino-1.cc/",
			observedAt: new Date("2026-12-22T00:01:00Z"),
			reporter: {},
		});
		const secondCase = await reportPaymentOnramp({
			submissionId: 1202n,
			sourceReportId: 51n,
			drop: banxaDrop,
			pageUrl: "https://casino-2.cc/",
			observedAt: new Date("2026-12-22T01:00:00Z"),
			reporter: {},
		});
		const distinctMerchant = await reportPaymentOnramp({
			submissionId: 1203n,
			sourceReportId: 52n,
			drop: otherBanxaDrop,
			pageUrl: "https://casino-3.cc/",
			observedAt: new Date("2026-12-22T02:00:00Z"),
			reporter: {},
		});

		expect(first.created).toBe(true);
		expect(replay).toMatchObject({ reportId: first.reportId, created: false });
		expect(replay.joined).toBeUndefined();
		expect(secondCase).toMatchObject({ reportId: first.reportId, created: false, joined: { submissionId: 1201n } });
		expect(distinctMerchant.created).toBe(true);
		expect(distinctMerchant.reportId).not.toBe(first.reportId);

		// X posts from the SAME @handle remain separate DSA notices (exempt from service-account collapse).
		const post1 = buildXPostReportRequest({
			submissionId: 1201n,
			sourceReportId: 50n,
			post: { postId: "1111111111", handle: "scammer", userId: "42", name: "Scammer", text: "Claim now", url: "https://x.com/scammer/status/1111111111", destinationUrl: "https://casino-1.cc/", createdAt: "2026-12-22T00:00:00Z", observedAt: "2026-12-22T00:00:00Z", ad: true },
			finding: "phishing",
			pageUrl: "https://casino-1.cc/",
			confirmedAt: new Date("2026-12-22T00:00:00Z"),
			pixelIds: [],
		});
		const post2 = buildXPostReportRequest({
			submissionId: 1202n,
			sourceReportId: 51n,
			post: { postId: "2222222222", handle: "scammer", userId: "42", name: "Scammer", text: "Claim again", url: "https://x.com/scammer/status/2222222222", destinationUrl: "https://casino-2.cc/", createdAt: "2026-12-22T01:00:00Z", observedAt: "2026-12-22T01:00:00Z", ad: true },
			finding: "phishing",
			pageUrl: "https://casino-2.cc/",
			confirmedAt: new Date("2026-12-22T01:00:00Z"),
			pixelIds: [],
		});
		expect(reportSubjectForRequest(post1)).toBeUndefined();
		const x1 = await AbuseRepository.createReport({ request: post1, reporter: {}, submissionId: 1201n });
		const x2 = await AbuseRepository.createReport({ request: post2, reporter: {}, submissionId: 1202n });
		expect(x1.created).toBe(true);
		expect(x2.created).toBe(true);
		expect(x2.reportId).not.toBe(x1.reportId);
	});

	test("an unsent awaiting_malware_proof report deduplicates another held report but never suppresses a ready-to-send report or sibling visit", async () => {
		await makeSubmission(1301n, "https://lure-hold-1.cc/");
		await makeSubmission(1302n, "https://lure-hold-2.cc/");
		await makeSubmission(1303n, "https://held-host.cc/login");

		const hold = {
			payload: { payloads: [], createdAt: "2026-12-22T00:00:00Z", attempt: 0 },
			nextAttemptAt: new Date(Date.now() + 60_000),
		};
		const req1 = linkedHostRequest({
			submissionId: 1301n,
			kind: "payload-host",
			allegationCategory: "malware",
			url: "https://cdn.held-host.cc/installer.dmg",
			description: "Held payload host 1.",
			originalRequest: { kind: "malware_payload_host" },
			evidenceName: "malware-payload-evidence.json",
		});
		const req2 = linkedHostRequest({
			submissionId: 1302n,
			kind: "payload-host",
			allegationCategory: "malware",
			url: "https://dl.held-host.cc/installer.dmg",
			description: "Held payload host 2.",
			originalRequest: { kind: "malware_payload_host" },
			evidenceName: "malware-payload-evidence.json",
		});

		const held1 = await AbuseRepository.createReport({ request: req1, reporter: {}, submissionId: 1301n, malwareProofHold: hold });
		expect(held1.created).toBe(true);
		expect((await AbuseRepository.getReport(held1.reportId))?.status).toBe("awaiting_malware_proof");

		// A second held malware report joins the existing held report so duplicates don't pile up.
		const held2 = await AbuseRepository.createReport({ request: req2, reporter: {}, submissionId: 1302n, malwareProofHold: hold });
		expect(held2).toMatchObject({ reportId: held1.reportId, created: false, joined: { submissionId: 1301n } });

		// `siteGroupReport` ignores unsent `awaiting_malware_proof` reports so sibling submissions still visit.
		expect(await siteGroupReport("held-host.cc")).toBeUndefined();

		// A ready-to-send primary phishing report is NOT silenced by an unsent `awaiting_malware_proof` report.
		const livePhish = await createPrimaryWebsiteReport(1303n, "https://held-host.cc/login");
		expect(livePhish.created).toBe(true);
		expect(livePhish.reportId).not.toBe(held1.reportId);
	});

	test("cdn_blocked, backend_down, and persistently_unreachable do NOT reopen duplicate reporting, while domain_suspended/domain_gone/host_suspended DO", async () => {
		expect(REOPENABLE_TAKEDOWN_STATES).toEqual(["domain_suspended", "domain_gone", "host_suspended"]);

		// Non-reopenable states: site group stays open and joined within the window, and expires cleanly after 30 days.
		let nextSub = 1400n;
		for (const state of ["cdn_blocked", "backend_down", "persistently_unreachable"] as const) {
			const domain = `stay-open-${state.replace(/_/g, "-")}.cc`;
			const sub1 = nextSub++;
			const sub2 = nextSub++;
			await makeSubmission(sub1, `https://a.${domain}/login`);
			await makeSubmission(sub2, `https://b.${domain}/login`);
			const first = await createPrimaryWebsiteReport(sub1, `https://a.${domain}/login`);
			await insertSiteCheck(first.reportId, state);

			// Still open for public API / duplicate-report checks.
			expect(openReportsOfGroups(await getDb(), [domain], new Date()).map((r) => r.reportId)).toEqual([first.reportId]);
			// Still open (not reopened) in `siteGroupReport`.
			expect(await siteGroupReport(domain)).toMatchObject({ reportId: first.reportId, takenDown: false });
			// A second submission joins instead of creating a duplicate report.
			const second = await createPrimaryWebsiteReport(sub2, `https://b.${domain}/login`);
			expect(second).toMatchObject({ reportId: first.reportId, created: false, joined: { submissionId: sub1 } });
			// After the 30-day window expires, a non-registrar/host state does not permanently silence future visits.
			const db = await getDb();
			db.update(abuseReports).set({ createdAt: new Date(Date.now() - REPORT_JOIN_WINDOW_MS - 60_000) }).where(eq(abuseReports.id, first.reportId)).run();
			expect(await siteGroupReport(domain)).toBeUndefined();
		}

		// Reopenable registrar/host takedown states: a confirmed return opens a fresh report.
		for (const state of REOPENABLE_TAKEDOWN_STATES) {
			const domain = `reopen-${state.replace(/_/g, "-")}.cc`;
			const sub1 = nextSub++;
			const sub2 = nextSub++;
			await makeSubmission(sub1, `https://a.${domain}/login`);
			await makeSubmission(sub2, `https://b.${domain}/login`);
			const first = await createPrimaryWebsiteReport(sub1, `https://a.${domain}/login`);
			await insertSiteCheck(first.reportId, state);

			expect(openReportsOfGroups(await getDb(), [domain], new Date())).toEqual([]);
			expect(await siteGroupReport(domain)).toMatchObject({ reportId: first.reportId, takenDown: true });
			const second = await createPrimaryWebsiteReport(sub2, `https://b.${domain}/login`);
			expect(second.created).toBe(true);
			expect(second.reportId).not.toBe(first.reportId);
		}
	});

	test("redirector and forged-validator reports can be re-reported after failure, takedown, or 30-day expiry", async () => {
		await makeSubmission(1501n, "https://lure-r1.cc/");
		await makeSubmission(1502n, "https://lure-r2.cc/");
		await makeSubmission(1503n, "https://lure-r3.cc/");
		await makeSubmission(1504n, "https://lure-r4.cc/");

		const makeReq = (submissionId: bigint) => linkedHostRequest({
			submissionId,
			kind: "redirector",
			allegationCategory: "phishing",
			url: "https://reopen-rotator.cc/go",
			description: "Redirector.",
			originalRequest: { kind: "phishing_redirector" },
			evidenceName: "redirector-evidence.json",
		});

		// 1. Ended `no_route` does not block re-reporting from a new case.
		const r1 = await AbuseRepository.createReport({ request: makeReq(1501n), reporter: {}, submissionId: 1501n });
		(await getDb()).update(abuseReports).set({ status: "no_route" }).where(eq(abuseReports.id, r1.reportId)).run();
		const r2 = await AbuseRepository.createReport({ request: makeReq(1502n), reporter: {}, submissionId: 1502n });
		expect(r2.created).toBe(true);
		expect(r2.reportId).not.toBe(r1.reportId);

		// 2. Confirmed `domain_suspended` takedown allows re-reporting when seen again.
		await insertSiteCheck(r2.reportId, "domain_suspended");
		const r3 = await AbuseRepository.createReport({ request: makeReq(1503n), reporter: {}, submissionId: 1503n });
		expect(r3.created).toBe(true);
		expect(r3.reportId).not.toBe(r2.reportId);

		// 3. Aging past 30 days allows re-reporting.
		(await getDb()).update(abuseReports).set({ createdAt: new Date(Date.now() - REPORT_JOIN_WINDOW_MS - 60_000) }).where(eq(abuseReports.id, r3.reportId)).run();
		const r4 = await AbuseRepository.createReport({ request: makeReq(1504n), reporter: {}, submissionId: 1504n });
		expect(r4.created).toBe(true);
		expect(r4.reportId).not.toBe(r3.reportId);
	});

	test("held malware lifecycle: retry with proof upgrades in-place, joined holds merge payloads, primary replay stays single, and release supersedes when a ready report exists", async () => {
		const db = await getDb();
		// A. Same-submission retry of a held payload-host WITH malicious proof upgrades in-place.
		await makeSubmission(1601n, "https://lure-upgrade.cc/");
		const reqHeld = linkedHostRequest({
			submissionId: 1601n,
			kind: "payload-host",
			allegationCategory: "malware",
			url: "https://cdn.upgrade-hold.cc/a.dmg",
			description: "Initial unverified payload host.",
			originalRequest: { kind: "malware_payload_host", phase: "unverified" },
			evidenceName: "malware-payload-evidence.json",
		});
		const held = await AbuseRepository.createReport({
			request: reqHeld,
			reporter: {},
			submissionId: 1601n,
			malwareProofHold: {
				payload: { payloads: [{ sha256: "a".repeat(64), url: "https://cdn.upgrade-hold.cc/a.dmg", verdicts: [], submittedAnalyses: [] }], heldAt: "2026-12-22T00:00:00Z", checkCount: 0 },
				nextAttemptAt: new Date(Date.now() + 60_000),
			},
		});
		expect((await AbuseRepository.getReport(held.reportId))?.status).toBe("awaiting_malware_proof");

		const reqVerified = linkedHostRequest({
			submissionId: 1601n,
			kind: "payload-host",
			allegationCategory: "malware",
			url: "https://cdn.upgrade-hold.cc/a.dmg",
			description: "Verified malicious payload host.",
			originalRequest: { kind: "malware_payload_host", phase: "verified" },
			evidenceName: "malware-payload-evidence.json",
		});
		const upgraded = await AbuseRepository.createReport({ request: reqVerified, reporter: {}, submissionId: 1601n });
		expect(upgraded).toMatchObject({ reportId: held.reportId, created: false });
		expect((await AbuseRepository.getReport(held.reportId))?.status).toBe("accepted");
		expect((await AbuseRepository.getReport(held.reportId))?.description).toBe("Verified malicious payload host.");
		expect(db.select().from(jobs).where(and(eq(jobs.reportId, held.reportId), eq(jobs.status, "queued"))).all().map((j) => j.jobType)).toEqual(["resolve_report"]);

		// B. Joining a held report merges distinct payload hashes into the existing `check_malware_proof` job.
		await makeSubmission(1602n, "https://lure-merge-1.cc/");
		await makeSubmission(1603n, "https://lure-merge-2.cc/");
		const hashA = "1".repeat(64);
		const hashB = "2".repeat(64);
		const holdA = await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1602n, kind: "payload-host", allegationCategory: "malware", url: "https://cdn.merge-hold.cc/a.zip", description: "Hold A.", originalRequest: { k: "a" }, evidenceName: "ev.json" }),
			reporter: {},
			submissionId: 1602n,
			malwareProofHold: {
				payload: { payloads: [{ sha256: hashA, url: "https://cdn.merge-hold.cc/a.zip", verdicts: [], submittedAnalyses: [] }], heldAt: "2026-12-22T00:00:00Z", checkCount: 0 },
				nextAttemptAt: new Date(Date.now() + 300_000),
			},
		});
		const holdB = await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1603n, kind: "payload-host", allegationCategory: "malware", url: "https://dl.merge-hold.cc/b.zip", description: "Hold B.", originalRequest: { k: "b" }, evidenceName: "ev.json" }),
			reporter: {},
			submissionId: 1603n,
			malwareProofHold: {
				payload: { payloads: [{ sha256: hashB, url: "https://dl.merge-hold.cc/b.zip", verdicts: [], submittedAnalyses: [] }], heldAt: "2026-12-22T00:05:00Z", checkCount: 0 },
				nextAttemptAt: new Date(Date.now() + 60_000),
			},
		});
		expect(holdB).toMatchObject({ reportId: holdA.reportId, created: false, joined: { submissionId: 1602n } });
		const checkJob = db.select().from(jobs).where(and(eq(jobs.reportId, holdA.reportId), eq(jobs.jobType, "check_malware_proof"), eq(jobs.status, "queued"))).get()!;
		expect((checkJob.payload as { payloads: Array<{ sha256: string }> }).payloads.map((p) => p.sha256)).toEqual([hashA, hashB]);

		// C. Releasing holdA after a ready phishing report already exists for `merge-hold.cc` supersedes instead of double-dispatching.
		await makeSubmission(1604n, "https://www.merge-hold.cc/login");
		const readyPhish = await createPrimaryWebsiteReport(1604n, "https://www.merge-hold.cc/login");
		expect(readyPhish.created).toBe(true);
		const released = await AbuseRepository.releaseMalwareProofReport({ reportId: holdA.reportId, mode: "verified" });
		expect(released).toBe(false);
		expect((await AbuseRepository.getReport(holdA.reportId))?.status).toBe("canceled");
		expect(db.select().from(jobs).where(and(eq(jobs.reportId, holdA.reportId), eq(jobs.jobType, "resolve_report"))).all()).toEqual([]);

		// D. Replaying a primary malware investigation already held in `awaiting_malware_proof` returns the existing report.
		await makeSubmission(1605n, "https://primary-hold-replay.cc/");
		const primaryReq = await validateAbuseReportRequest({
			targets: ["primary-hold-replay.cc"],
			allegationCategory: "malware",
			description: "Malware page.",
			observedUrls: [{ target: "primary-hold-replay.cc", urls: ["https://primary-hold-replay.cc/"] }],
		});
		const primaryFirst = await AbuseRepository.createReport({
			request: primaryReq,
			reporter: {},
			submissionId: 1605n,
			subject: websiteReportSubject("https://primary-hold-replay.cc/"),
			investigation: { payload: { pageUrl: "https://primary-hold-replay.cc/" } },
		});
		db.update(abuseReports).set({ status: "awaiting_malware_proof" }).where(eq(abuseReports.id, primaryFirst.reportId)).run();
		const primaryReplay = await AbuseRepository.createReport({
			request: primaryReq,
			reporter: {},
			submissionId: 1605n,
			subject: websiteReportSubject("https://primary-hold-replay.cc/"),
			investigation: { payload: { pageUrl: "https://primary-hold-replay.cc/" } },
		});
		expect(primaryReplay).toMatchObject({ reportId: primaryFirst.reportId, created: false });
		expect(await AbuseRepository.listReportsForSubmission(1605n)).toHaveLength(1);
	});

	test("same-submission cross-kind ignores ended reports, watch probes never join holds, and IPv6 targets deduplicate", async () => {
		const db = await getDb();
		// Same-submission failed payload-host does not swallow a fresh data-drop on the same host.
		await makeSubmission(1701n, "https://lure-same-sub.cc/");
		const failedPayload = await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1701n, kind: "payload-host", allegationCategory: "malware", url: "https://drop-same.cc/a.js", description: "Payload.", originalRequest: { k: "p" }, evidenceName: "p.json" }),
			reporter: {},
			submissionId: 1701n,
		});
		db.update(abuseReports).set({ status: "failed" }).where(eq(abuseReports.id, failedPayload.reportId)).run();
		const freshDrop = await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1701n, kind: "data-drop", allegationCategory: "malware", url: "https://drop-same.cc/loot", description: "Drop.", originalRequest: { k: "d" }, evidenceName: "d.json" }),
			reporter: {},
			submissionId: 1701n,
		});
		expect(freshDrop.created).toBe(true);
		expect(freshDrop.reportId).not.toBe(failedPayload.reportId);

		// Redirector-watch probe does NOT join a 5-day-old `awaiting_malware_proof` hold.
		await makeSubmission(1702n, "https://lure-watch-hold.cc/");
		const heldForWatch = await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1702n, kind: "payload-host", allegationCategory: "malware", url: "https://cdn.watch-target.cc/x.bin", description: "Held.", originalRequest: { k: "w" }, evidenceName: "w.json" }),
			reporter: {},
			submissionId: 1702n,
			malwareProofHold: { payload: { payloads: [], heldAt: "2026-12-17T00:00:00Z", checkCount: 0 }, nextAttemptAt: new Date(Date.now() + 60_000) },
		});
		db.update(abuseReports).set({ createdAt: new Date(Date.now() - 5 * 86_400_000) }).where(eq(abuseReports.id, heldForWatch.reportId)).run();
		await SubmissionsEntity.create({
			id: 1703n,
			kind: "website",
			data: { kind: "website", website: { url: "https://watch-target.cc/login" } },
			dedupeKey: "watch-probe#1703",
			source: "redirector-watch:123",
			status: "reported",
		});
		const watchPhish = await createPrimaryWebsiteReport(1703n, "https://watch-target.cc/login");
		expect(watchPhish.created).toBe(true);
		expect(watchPhish.reportId).not.toBe(heldForWatch.reportId);

		// IPv6 targets deduplicate cleanly across submissions and report kinds.
		await makeSubmission(1704n, "https://lure-v6-a.cc/");
		await makeSubmission(1705n, "https://lure-v6-b.cc/");
		const v6Payload = await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1704n, kind: "payload-host", allegationCategory: "malware", url: "https://[2606:4700:4700::1111]/a", description: "IPv6 payload.", originalRequest: { k: "v6a" }, evidenceName: "v6a.json" }),
			reporter: {},
			submissionId: 1704n,
		});
		const v6Drop = await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1705n, kind: "data-drop", allegationCategory: "malware", url: "https://[2606:4700:4700::1111]/b", description: "IPv6 drop.", originalRequest: { k: "v6b" }, evidenceName: "v6b.json" }),
			reporter: {},
			submissionId: 1705n,
		});
		expect(v6Payload.created).toBe(true);
		expect(v6Drop).toMatchObject({ reportId: v6Payload.reportId, created: false, joined: { submissionId: 1704n } });
	});

	test("cross-kind joins keep campaign sites accurate, avoid mutual retraction deadlocks, expose derived sibling hosts to registrars, and do not suppress visits after domain revival", async () => {
		// 1. Mutual cross-kind joins do NOT deadlock retraction AND do not corrupt campaign sites.
		await makeSubmission(1801n, "https://alpha-mutual.cc/");
		await makeSubmission(1802n, "https://beta-mutual.cc/");
		const rAlpha = await createPrimaryWebsiteReport(1801n, "https://alpha-mutual.cc/");
		const rBeta = await createPrimaryWebsiteReport(1802n, "https://beta-mutual.cc/");
		const aDerivedOnBeta = await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1801n, kind: "payload-host", allegationCategory: "malware", url: "https://cdn.beta-mutual.cc/p.js", description: "Payload.", originalRequest: { k: "ab" }, evidenceName: "ab.json" }),
			reporter: {},
			submissionId: 1801n,
		});
		const bDerivedOnAlpha = await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1802n, kind: "payload-host", allegationCategory: "malware", url: "https://cdn.alpha-mutual.cc/p.js", description: "Payload.", originalRequest: { k: "ba" }, evidenceName: "ba.json" }),
			reporter: {},
			submissionId: 1802n,
		});
		expect(aDerivedOnBeta).toMatchObject({ reportId: rBeta.reportId, created: false, joined: { submissionId: 1802n } });
		expect(bDerivedOnAlpha).toMatchObject({ reportId: rAlpha.reportId, created: false, joined: { submissionId: 1801n } });

		// Derived join surfaces `cdn.beta-mutual.cc` in `listGroupHostUrls(rBeta)` without leaking `alpha-mutual.cc`.
		expect(await listGroupHostUrls(rBeta.reportId)).toEqual(["https://cdn.beta-mutual.cc/p.js"]);
		expect(await listGroupHostUrls(rAlpha.reportId)).toEqual(["https://cdn.alpha-mutual.cc/p.js"]);

		// Campaign sites for 1801n contain ONLY `alpha-mutual.cc` (NOT `beta-mutual.cc`).
		expect((await CampaignRepository.listCaseSites(1801n)).map((s) => s.reportId)).toEqual([rAlpha.reportId]);
		expect((await CampaignRepository.listCaseSites(1802n)).map((s) => s.reportId)).toEqual([rBeta.reportId]);

		// Both cases can be retracted cleanly without mutual deadlock.
		const dryA = await retractSubmission({ submissionId: 1801n, reason: "False positive on alpha-mutual.cc.", dryRun: true });
		expect(dryA.standingCases).toEqual([]);
		const retA = await retractSubmission({ submissionId: 1801n, reason: "False positive on alpha-mutual.cc." });
		expect(retA.cases).toEqual(["1801"]);
		const retB = await retractSubmission({ submissionId: 1802n, reason: "False positive on beta-mutual.cc." });
		expect(retB.cases).toEqual(["1802"]);

		// 2. Primary website joining a keyed `payload-host` report STILL appears in `CampaignRepository.listCaseSites`.
		await makeSubmission(1803n, "https://lure-camp.cc/");
		await makeSubmission(1804n, "https://www.camp-join.cc/login");
		const keyedFirst = await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1803n, kind: "payload-host", allegationCategory: "malware", url: "https://cdn.camp-join.cc/drop.zip", description: "Payload.", originalRequest: { k: "cj" }, evidenceName: "cj.json" }),
			reporter: {},
			submissionId: 1803n,
		});
		const primaryJoined = await createPrimaryWebsiteReport(1804n, "https://www.camp-join.cc/login");
		expect(primaryJoined).toMatchObject({ reportId: keyedFirst.reportId, created: false, joined: { submissionId: 1803n } });
		expect((await CampaignRepository.listCaseSites(1804n)).map((s) => s.reportId)).toEqual([keyedFirst.reportId]);

		// 3. Historical `domain_suspended` followed by `online` no longer suppresses sibling visits.
		await makeSubmission(1805n, "https://a.revived-domain.cc/");
		const rRevived = await createPrimaryWebsiteReport(1805n, "https://a.revived-domain.cc/");
		const baseTs = Date.now();
		await insertSiteCheck(rRevived.reportId, "domain_suspended", new Date(baseTs + 1_000));
		expect(await siteGroupReport("revived-domain.cc")).toMatchObject({ reportId: rRevived.reportId, takenDown: true });
		await insertSiteCheck(rRevived.reportId, "online", new Date(baseTs + 2_000));
		expect(await siteGroupReport("revived-domain.cc")).toBeUndefined();
		await SubmissionsEntity.create({
			id: 1806n,
			kind: "website",
			data: { kind: "website", website: { url: "https://b.revived-domain.cc/" } },
			dedupeKey: "revived-sibling-1806",
			siteGroup: "revived-domain.cc",
			status: "queued",
		});
		const sibling = (await SubmissionsEntity.get(1806n))!;
		expect(await decideSiblingVisit(sibling as WebsiteCase)).toEqual({ kind: "visit" });
	});

	test("round-2 edge cases: investigating doesn't supersede verified hold, concurrent running-check merges preserve all hashes & refresh window, supersede transfers prior joins & repeated retry returns survivor, multi-host joins & retracted exclusions, multi-report revival, same-owner primary & hold merge", async () => {
		const db = await getDb();

		// 1. `investigating` report MUST NOT supersede a verified held report.
		await makeSubmission(1901n, "https://lure-inv-1.cc/");
		await makeSubmission(1902n, "https://inv-target.cc/");
		const heldInv = await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1901n, kind: "payload-host", allegationCategory: "malware", url: "https://cdn.inv-target.cc/a.zip", description: "Held.", originalRequest: { k: "inv1" }, evidenceName: "ev.json" }),
			reporter: {},
			submissionId: 1901n,
			malwareProofHold: { payload: { payloads: [{ sha256: "a".repeat(64), url: "https://cdn.inv-target.cc/a.zip", verdicts: [], submittedAnalyses: [] }], heldAt: "2026-12-22T00:00:00Z", checkCount: 0 }, nextAttemptAt: new Date(Date.now() + 60_000) },
		});
		const primaryInvReq = await validateAbuseReportRequest({
			targets: ["inv-target.cc"],
			allegationCategory: "malware",
			description: "Investigating page.",
			observedUrls: [{ target: "inv-target.cc", urls: ["https://inv-target.cc/"] }],
		});
		const primaryInv = await AbuseRepository.createReport({
			request: primaryInvReq,
			reporter: {},
			submissionId: 1902n,
			subject: websiteReportSubject("https://inv-target.cc/"),
			investigation: { payload: { pageUrl: "https://inv-target.cc/" } },
		});
		expect((await AbuseRepository.getReport(primaryInv.reportId))?.status).toBe("investigating");
		expect(await AbuseRepository.releaseMalwareProofReport({ reportId: heldInv.reportId, mode: "verified" })).toBe(true);
		expect((await AbuseRepository.getReport(heldInv.reportId))?.status).toBe("accepted");

		// 2. Multiple joins (B and C) during a RUNNING check preserve [A, B, C] AND refresh an 8-day-old hold's polling window.
		await makeSubmission(1903n, "https://lure-run-a.cc/");
		await makeSubmission(1904n, "https://lure-run-b.cc/");
		await makeSubmission(1905n, "https://lure-run-c.cc/");
		const hA = "a".repeat(64);
		const hB = "b".repeat(64);
		const hC = "c".repeat(64);
		const oldHeldAt = "2026-12-10T00:00:00.000Z";
		const runHoldA = await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1903n, kind: "payload-host", allegationCategory: "malware", url: "https://cdn1.run-merge.cc/a.bin", description: "A.", originalRequest: { k: "ra" }, evidenceName: "ev.json" }),
			reporter: {},
			submissionId: 1903n,
			malwareProofHold: { payload: { payloads: [{ sha256: hA, url: "https://cdn1.run-merge.cc/a.bin", verdicts: [], submittedAnalyses: [] }], heldAt: oldHeldAt, checkCount: 10 }, nextAttemptAt: new Date(Date.now() + 60_000) },
		});
		const runningJob = db.select().from(jobs).where(and(eq(jobs.reportId, runHoldA.reportId), eq(jobs.jobType, "check_malware_proof"))).get()!;
		db.update(jobs).set({ status: "running" }).where(eq(jobs.id, runningJob.id)).run();

		// Join B and Join C while runningJob is in flight.
		await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1904n, kind: "payload-host", allegationCategory: "malware", url: "https://cdn2.run-merge.cc/b.bin", description: "B.", originalRequest: { k: "rb" }, evidenceName: "ev.json" }),
			reporter: {},
			submissionId: 1904n,
			malwareProofHold: { payload: { payloads: [{ sha256: hB, url: "https://cdn2.run-merge.cc/b.bin", verdicts: [], submittedAnalyses: [] }], heldAt: "2026-12-22T00:00:00.000Z", checkCount: 0 }, nextAttemptAt: new Date(Date.now() + 60_000) },
		});
		await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1905n, kind: "payload-host", allegationCategory: "malware", url: "https://cdn3.run-merge.cc/c.bin", description: "C.", originalRequest: { k: "rc" }, evidenceName: "ev.json" }),
			reporter: {},
			submissionId: 1905n,
			malwareProofHold: { payload: { payloads: [{ sha256: hC, url: "https://cdn3.run-merge.cc/c.bin", verdicts: [], submittedAnalyses: [] }], heldAt: "2026-12-22T00:01:00.000Z", checkCount: 0 }, nextAttemptAt: new Date(Date.now() + 60_000) },
		});
		// Also test same-owner retry with a 4th hash D merges into the same held report.
		const hD = "d".repeat(64);
		await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1903n, kind: "payload-host", allegationCategory: "malware", url: "https://cdn1.run-merge.cc/a.bin", description: "A retry.", originalRequest: { k: "rd" }, evidenceName: "ev.json" }),
			reporter: {},
			submissionId: 1903n,
			malwareProofHold: { payload: { payloads: [{ sha256: hD, url: "https://cdn1.run-merge.cc/d.bin", verdicts: [], submittedAnalyses: [] }], heldAt: "2026-12-22T00:02:00.000Z", checkCount: 0 }, nextAttemptAt: new Date(Date.now() + 60_000) },
		});

		// Finish the running check 12 days after `oldHeldAt` (would be expired without refresh!).
		await checkMalwareProof(
			{ reportId: runHoldA.reportId, jobId: runningJob.id, payload: runningJob.payload },
			{
				pipelineConfig: () => ({ storeRoot: undefined, malwareBazaarAuthKey: undefined, virusTotalApiKey: "vt-key", uploadPermitted: new Set(), retentionMs: 86_400_000 }),
				lookupPayload: async () => [{ provider: "virustotal", state: "not_found" }],
				now: () => new Date(),
			},
		);
		const successor = db.select().from(jobs).where(and(eq(jobs.reportId, runHoldA.reportId), eq(jobs.jobType, "check_malware_proof"), eq(jobs.status, "queued"))).get()!;
		expect(successor).toBeDefined();
		expect((successor.payload as { payloads: Array<{ sha256: string }> }).payloads.map((p) => p.sha256)).toEqual([hA, hB, hC, hD]);

		// 3. Superseding a hold transfers BOTH its owner AND previously joined cases (with URLs), and repeating verified retry returns the survivor.
		await makeSubmission(1906n, "https://www.run-merge.cc/login");
		const survivor = await createPrimaryWebsiteReport(1906n, "https://www.run-merge.cc/login");
		const verifiedRetry = linkedHostRequest({ submissionId: 1903n, kind: "payload-host", allegationCategory: "malware", url: "https://cdn1.run-merge.cc/a.bin", description: "Now verified.", originalRequest: { k: "ver" }, evidenceName: "ev.json" });
		const superseded1 = await AbuseRepository.createReport({ request: verifiedRetry, reporter: {}, submissionId: 1903n });
		expect(superseded1).toMatchObject({ reportId: survivor.reportId, created: false, joined: { submissionId: 1906n } });
		expect((await AbuseRepository.getReport(runHoldA.reportId))?.status).toBe("canceled");
		// Prior joined cases 1904n and 1905n (and owner 1903n) were transferred to `survivor` with their sibling URLs.
		const survivorJoinedSubs = db.select({ submissionId: abuseReportCases.submissionId }).from(abuseReportCases).where(eq(abuseReportCases.reportId, survivor.reportId)).all().map((r) => r.submissionId).sort();
		expect(survivorJoinedSubs).toEqual([1903n, 1904n, 1905n]);
		expect(await listGroupHostUrls(survivor.reportId)).toEqual([
			"https://cdn1.run-merge.cc/a.bin",
			"https://cdn2.run-merge.cc/b.bin",
			"https://cdn3.run-merge.cc/c.bin",
		]);
		// Repeating the identical verified retry still resolves to `survivor`, NEVER the canceled hold.
		const superseded2 = await AbuseRepository.createReport({ request: verifiedRetry, reporter: {}, submissionId: 1903n });
		expect(superseded2).toMatchObject({ reportId: survivor.reportId, created: false, joined: { submissionId: 1906n } });

		// 4. Multiple distinct sibling hosts joined by the SAME case all appear in `listGroupHostUrls`, and retracting that case removes them.
		await makeSubmission(1907n, "https://www.multi-sib.cc/");
		await makeSubmission(1908n, "https://lure-multi-sib.cc/");
		const rMulti = await createPrimaryWebsiteReport(1907n, "https://www.multi-sib.cc/");
		await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1908n, kind: "payload-host", allegationCategory: "malware", url: "https://dl1.multi-sib.cc/1.bin", description: "DL1.", originalRequest: { k: "m1" }, evidenceName: "ev.json" }),
			reporter: {},
			submissionId: 1908n,
		});
		await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1908n, kind: "data-drop", allegationCategory: "malware", url: "https://c2.multi-sib.cc/2.bin", description: "C2.", originalRequest: { k: "m2" }, evidenceName: "ev.json" }),
			reporter: {},
			submissionId: 1908n,
		});
		expect(await listGroupHostUrls(rMulti.reportId)).toEqual(["https://dl1.multi-sib.cc/1.bin", "https://c2.multi-sib.cc/2.bin"]);
		await retractSubmission({ submissionId: 1908n, reason: "False positive lure case." });
		expect(await listGroupHostUrls(rMulti.reportId)).toEqual([]);

		// 5. Same submission creating a keyed derived report then an unkeyed primary report on the same host preserves campaign site membership.
		await makeSubmission(1909n, "https://same-owner-primary.cc/");
		await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1909n, kind: "payload-host", allegationCategory: "malware", url: "https://same-owner-primary.cc/p.bin", description: "Derived.", originalRequest: { k: "sop" }, evidenceName: "ev.json" }),
			reporter: {},
			submissionId: 1909n,
		});
		const ownPrimary = await createPrimaryWebsiteReport(1909n, "https://same-owner-primary.cc/");
		expect(ownPrimary.created).toBe(true);
		expect((await CampaignRepository.listCaseSites(1909n)).map((s) => s.reportId)).toEqual([ownPrimary.reportId]);

		// 6. Multi-report revival: older `domain_suspended` report + newer `domain_suspended -> online` report does NOT suppress sibling visits.
		await makeSubmission(1910n, "https://a.multi-revive.cc/");
		await makeSubmission(1911n, "https://b.multi-revive.cc/");
		const rOld = await createPrimaryWebsiteReport(1910n, "https://a.multi-revive.cc/");
		const multiBaseTs = Date.now();
		await insertSiteCheck(rOld.reportId, "domain_suspended", new Date(multiBaseTs + 1_000));
		const rNew = await createPrimaryWebsiteReport(1911n, "https://b.multi-revive.cc/");
		expect(rNew.created).toBe(true);
		await insertSiteCheck(rNew.reportId, "domain_suspended", new Date(multiBaseTs + 2_000));
		expect(await siteGroupReport("multi-revive.cc")).toMatchObject({ reportId: rNew.reportId, takenDown: true });
		await insertSiteCheck(rNew.reportId, "online", new Date(multiBaseTs + 3_000));
		expect(await siteGroupReport("multi-revive.cc")).toBeUndefined();

		// 7. Round-3 edge cases:
		// (a) Superseded hold rotates both idempotencyKey & trackingTokenHash so:
		//     - it never looks like an unkeyed primary report (`CampaignRepository.listCaseSites` excludes it, primary report creates cleanly), and
		//     - if the survivor later fails, repeating the identical verified retry creates a fresh report without UNIQUE(tracking_token_hash).
		await makeSubmission(1920n, "https://lure-supersede-1920.cc/");
		await makeSubmission(1921n, "https://www.supersede-retry.cc/");
		const heldForFail = await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1920n, kind: "payload-host", allegationCategory: "malware", url: "https://cdn1.supersede-retry.cc/a.bin", description: "Held.", originalRequest: { k: "sf1" }, evidenceName: "ev.json" }),
			reporter: {},
			submissionId: 1920n,
			malwareProofHold: { payload: { payloads: [{ sha256: "e".repeat(64), url: "https://cdn1.supersede-retry.cc/a.bin", verdicts: [], submittedAnalyses: [] }], heldAt: "2026-12-22T00:00:00Z", checkCount: 0 }, nextAttemptAt: new Date(Date.now() + 60_000) },
		});
		// Case 1921n joins heldForFail on cdn2, then files ready primary report on www (owner = 1921n).
		await AbuseRepository.createReport({
			request: linkedHostRequest({ submissionId: 1921n, kind: "payload-host", allegationCategory: "malware", url: "https://cdn2.supersede-retry.cc/b.bin", description: "Joined held.", originalRequest: { k: "sf2" }, evidenceName: "ev.json" }),
			reporter: {},
			submissionId: 1921n,
			malwareProofHold: { payload: { payloads: [{ sha256: "f".repeat(64), url: "https://cdn2.supersede-retry.cc/b.bin", verdicts: [], submittedAnalyses: [] }], heldAt: "2026-12-22T00:01:00Z", checkCount: 0 }, nextAttemptAt: new Date(Date.now() + 60_000) },
		});
		const ownerSurvivor = await createPrimaryWebsiteReport(1921n, "https://www.supersede-retry.cc/");
		const verifiedReq = linkedHostRequest({ submissionId: 1920n, kind: "payload-host", allegationCategory: "malware", url: "https://cdn1.supersede-retry.cc/a.bin", description: "Verified.", originalRequest: { k: "sfv" }, evidenceName: "ev.json" });
		const supRes = await AbuseRepository.createReport({ request: verifiedReq, reporter: {}, submissionId: 1920n });
		expect(supRes).toMatchObject({ reportId: ownerSurvivor.reportId, created: false, joined: { submissionId: 1921n } });
		// Both owner's prior joined sibling URL (`cdn2`) AND superseded owner's URL (`cdn1`) appear in `listGroupHostUrls(ownerSurvivor)`.
		expect(await listGroupHostUrls(ownerSurvivor.reportId)).toEqual([
			"https://cdn2.supersede-retry.cc/b.bin",
			"https://cdn1.supersede-retry.cc/a.bin",
		]);
		// Superseded derived report is NEVER returned as an unkeyed primary site in campaigns.
		expect((await CampaignRepository.listCaseSites(1920n)).filter((s) => s.reportId === heldForFail.reportId)).toEqual([]);
		// If survivor later fails, repeating the identical verified retry succeeds cleanly without UNIQUE constraint error.
		db.update(abuseReports).set({ status: "failed" }).where(eq(abuseReports.id, ownerSurvivor.reportId)).run();
		const freshAfterSurvivorFail = await AbuseRepository.createReport({ request: verifiedReq, reporter: {}, submissionId: 1920n });
		expect(freshAfterSurvivorFail.created).toBe(true);
		expect(freshAfterSurvivorFail.reportId).not.toBe(heldForFail.reportId);

		// (b) `releaseInvestigatedReport` supersedes when a verified hold became `accepted` while the investigation was running.
		expect(await AbuseRepository.releaseInvestigatedReport({ reportId: primaryInv.reportId, findings: ["Investigated."], evidence: [] })).toBe(false);
		expect((await AbuseRepository.getReport(primaryInv.reportId))?.status).toBe("canceled");
		expect(db.select().from(jobs).where(and(eq(jobs.reportId, primaryInv.reportId), eq(jobs.jobType, "resolve_report"))).all()).toEqual([]);
	});
});
