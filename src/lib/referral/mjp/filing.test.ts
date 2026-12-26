import { expect, test } from "bun:test";

import { prepareComplaint, prepareSupplement } from "../service";
import { getCampaignOverview } from "../overview";
import { approveDraftedMail } from "../../abuse/approval/drafted_mail";
import { AbuseRepository } from "../../abuse/repository";
import { campaignFixtures, deliver, kit, sendJobs } from "../../campaign/mail_testing";
import { CampaignRepository } from "../../campaign/repository";
import { useEmailWorker } from "../../abuse/worker/email.fixtures";
import { tamperBlob } from "../../db/test_helpers";
import { sha256Hex } from "../../util/hash";
import { MjpRepository } from "./repository";
import { dispatchMjpSubmission, recordManualMjpSubmission, submitCampaignViaMjp, type MjpServiceDependencies } from "./service";

useEmailWorker();

const deps: MjpServiceDependencies = {
	now: () => new Date("2026-12-01T10:00:00Z"),
	fetch: async () => { throw new Error("No network during filing preparation"); },
	complainant: () => ({ name: "Example Sender", addressLines: ["Beispielstraße 1", "12345 München"] }),
	dossier: { lookupNetwork: {
		registered: async () => "DE",
		located: async () => "DE",
		resolve: async () => ["192.0.2.1"],
		asns: async () => [64496],
	} },
};

async function campaign() {
	const { reportedSite, memberOf, campaignOf } = campaignFixtures();
	const add = async (id: bigint) => {
		await reportedSite(id, `case-${id}.example.${id === 1n ? "com" : id === 2n ? "net" : id === 3n ? "org" : "de"}`);
		await CampaignRepository.recordIndicators(memberOf(id), [kit("a".repeat(64))]);
	};
	await add(1n);
	await add(2n);
	const campaignId = await campaignOf(1n);
	return {
		add, memberOf, campaignId,
		params: { campaignId, authorityId: "by-zcb", readerSafeId: "DE.TEST.RECIPIENT", kind: "complaint", queueIfOffline: true } as const,
	};
}

test("an offline filing keeps the exact three approved PDFs with their recipient and sites", async () => {
	const { params } = await campaign();
	const queued = await submitCampaignViaMjp(params, deps);
	expect(queued.status).toBe("queued");
	expect(queued.documents).toHaveLength(3);
	const saved = await MjpRepository.getSubmission(BigInt(queued.id));
	expect(saved?.approvedFiling?.readerSafeId).toBe(params.readerSafeId);
	expect(saved?.approvedFiling?.subject).toBe(queued.subject);
	expect(saved?.approvedFiling?.sites.map((site) => site.url).sort()).toEqual([
		"https://case-1.example.com/login", "https://case-2.example.net/login",
	]);
	for (const document of queued.documents) {
		const bytes = await MjpRepository.readApprovedPdf(BigInt(queued.id), document.kind);
		expect(bytes.fileName).toBe(document.fileName);
		expect(Buffer.from(bytes.bytes).subarray(0, 5).toString()).toBe("%PDF-");
		expect(sha256Hex(Buffer.from(bytes.bytes))).toBe(document.sha256);
	}
});

test("operator filings stay out of public report downloads and evidence listings", async () => {
	const { GET: publicDownload } = await import("../../../app/api/reports/[reportId]/artifacts/[artifactId]/route");
	const { params } = await campaign();
	const queued = await submitCampaignViaMjp(params, deps);
	const manifest = (await MjpRepository.getSubmission(BigInt(queued.id)))!.approvedFiling!;
	const reportId = BigInt(manifest.reportId);
	const publicId = await AbuseRepository.saveArtifact({ reportId, name: "notes.txt", kind: "report_notes", mimeType: "text/plain", buffer: Buffer.from("notes") });
	const download = (artifactId: string) => publicDownload(new Request("https://example.test/"), { params: Promise.resolve({ reportId: manifest.reportId, artifactId }) });
	expect((await download(manifest.documents[0]!.artifactId)).status).toBe(404);
	expect((await download(publicId.toString())).status).toBe(200);
	for (const results of [await AbuseRepository.listArtifactMetadata(reportId), await AbuseRepository.listArtifacts(reportId)]) {
		expect(results.map((result) => result.name)).toContain("notes.txt");
		expect(results.some((result) => result.name.endsWith(".pdf"))).toBe(false);
	}
});

test("an authority that already received A and B cannot be sent an empty supplement in either filing flow", async () => {
	const { params, campaignId } = await campaign();
	await recordManualMjpSubmission(params, deps);
	const supplement = { ...params, kind: "supplement" } as const;
	await expect(submitCampaignViaMjp(supplement, deps)).rejects.toThrow("has received every site");
	await expect(recordManualMjpSubmission(supplement, deps)).rejects.toThrow("has received every site");
	await expect(submitCampaignViaMjp(params, deps)).rejects.toThrow("already");
	expect((await MjpRepository.listSubmissionsForCampaign(campaignId)).map((row) => row.kind)).toEqual(["complaint"]);
});

test("an email supplement follows a manual filing for that authority and reserves only C", async () => {
	const { params, campaignId, add, memberOf } = await campaign();
	await recordManualMjpSubmission({ ...params, caseReference: "Case 123" }, deps);
	await expect(prepareComplaint(campaignId, params.authorityId, deps)).rejects.toThrow("already");
	await expect(prepareSupplement(campaignId, params.authorityId, deps)).rejects.toThrow("has received every site");
	await add(3n);
	const route = await prepareSupplement(campaignId, params.authorityId, deps);
	expect(route.resolutionSnapshot.memberKeys).toEqual([`3:${memberOf(3n).reportId}`]);
	expect(route.resolutionSnapshot.approvalDraft).toMatchObject({ subject: expect.stringContaining("Case 123") });
	await expect(submitCampaignViaMjp({ ...params, kind: "supplement" }, deps)).rejects.toThrow("still waits for approval");
	const authorities = (await getCampaignOverview(campaignId))!.authorities;
	expect(authorities.find((entry) => entry.id === params.authorityId)).toMatchObject({
		unreportedSiteCount: 0, hasComplaint: true, hasDraftAwaitingApproval: true, reportedSiteCount: 2,
	});
	expect(authorities.find((entry) => entry.id === "by-zac")).toMatchObject({ unreportedSiteCount: 3, hasComplaint: false });
});

test("an authority draft cannot be approved or sent after a contributing observation is withdrawn", async () => {
	const { params, campaignId, memberOf } = await campaign();
	const pending = await prepareComplaint(campaignId, params.authorityId, deps);
	const approved = await prepareComplaint(campaignId, "by-zac", deps);
	await approveDraftedMail(approved.id, { revision: approved.draftRevision });
	await CampaignRepository.removeMember(memberOf(2n));

	await expect(approveDraftedMail(pending.id, { revision: pending.draftRevision })).rejects.toThrow("withdrawn");
	expect(await sendJobs(pending.id)).toHaveLength(0);
	expect(await deliver(approved.id)).toBe("");
	expect((await AbuseRepository.getRoute(approved.id))?.status).toBe("canceled");
});

async function activeSession() {
	const now = deps.now!();
	await MjpRepository.saveSession({
		jsessionId: "TEST", xsrfToken: "TEST", status: "active", userSafeId: "TEST.SENDER", userDisplayName: "Sender",
		inactivityTimeout: null, absoluteTimeout: null, lastKeepAliveAt: now, lastError: null, now,
	});
}

for (const condition of ["withdrawn", "damaged"] as const) {
	test(`a ${condition} filing is paused before any external request`, async () => {
		const { params, add, memberOf } = await campaign();
		await recordManualMjpSubmission(params, deps);
		await add(3n);
		const queued = await submitCampaignViaMjp({ ...params, kind: "supplement" }, deps);
		const id = BigInt(queued.id);
		if (condition === "withdrawn") await CampaignRepository.removeMember(memberOf(3n));
		else tamperBlob(queued.documents[1]!.sha256, Buffer.from("wrong contents"));
		await activeSession();
		let requests = 0;
		const dispatch = () => dispatchMjpSubmission(id, { ...deps, fetch: async () => { requests++; throw new Error("No request expected"); } });
		expect(await dispatch()).toBe(false);
		expect(await dispatch()).toBe(false);
		const after = await MjpRepository.getSubmission(id);
		expect(after?.status).toBe("paused");
		expect(after?.lastError).toContain(condition);
		expect(after?.messageUuid).toBeNull();
		expect(requests).toBe(0);
	});
}

test("two operators cannot commit the same filing twice across channels", async () => {
	const { params, campaignId } = await campaign();
	const rows = () => MjpRepository.listSubmissionsForCampaign(campaignId);
	const attempts = await Promise.allSettled([submitCampaignViaMjp(params, deps), submitCampaignViaMjp(params, deps)]);
	expect(attempts.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
	expect(await rows()).toHaveLength(1);
	await expect(recordManualMjpSubmission(params, deps)).rejects.toThrow("already");
	await expect(prepareComplaint(campaignId, params.authorityId, deps)).rejects.toThrow("already");
	expect(await rows()).toHaveLength(1);
});

test("simultaneous email drafts commit once with both CSVs and stop a second filing channel", async () => {
	const { params, campaignId, add } = await campaign();
	await recordManualMjpSubmission(params, deps);
	await add(3n);
	const draft = () => prepareSupplement(campaignId, params.authorityId, deps);
	const attempts = await Promise.allSettled([draft(), draft()]);
	expect(attempts.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
	const mails = (await getCampaignOverview(campaignId))!.mails;
	expect(mails).toHaveLength(1);
	expect(mails[0]!.attachments.map((item) => item.name)).toEqual(["sites.csv", "indicators.csv"]);
	await expect(recordManualMjpSubmission({ ...params, kind: "supplement" }, deps)).rejects.toThrow("still waits for approval");
});

test("operator preview, approval and saved history address the same PDFs, scoped to one campaign", async () => {
	const { prepareMjpFiling } = await import("./service");
	const { GET } = await import("../../../app/api/operator/campaigns/[id]/mjp/pdf/[kind]/route");
	const { POST } = await import("../../../app/api/operator/campaigns/[id]/mjp/route");
	const { campaignId, params, add } = await campaign();
	const preview = await prepareMjpFiling(params, deps);
	expect(preview.status).toBe("prepared");
	expect(preview.newSites).toHaveLength(2);
	expect((await MjpRepository.listQueuedSubmissions(deps.now!()))).toHaveLength(0);
	await add(3n);
	const previous = process.env.OPERATOR_PASSWORD;
	const password = "test-operator-password";
	process.env.OPERATOR_PASSWORD = password;
	const headers = { authorization: `Basic ${btoa("operator:" + password)}`, "content-type": "application/json" };
	try {
		const url = `https://example.test/api/operator/campaigns/${campaignId}/mjp`;
		const pdfUrl = url + "/pdf/complaint?submissionId=" + preview.id;
		const read = (id = campaignId, authenticated = true) => GET(new Request(pdfUrl, authenticated ? { headers } : {}), {
			params: Promise.resolve({ id: String(id), kind: "complaint" }),
		});
		expect((await read(campaignId, false)).status).toBe(401);
		expect((await read(9999n)).status).toBe(404);
		const document = await read();
		expect(document.status).toBe(200);
		expect(document.headers.get("cache-control")).toContain("no-store");
		const downloaded = Buffer.from(await document.arrayBuffer());
		expect(sha256Hex(downloaded)).toBe(preview.documents[0]!.sha256);
		const approve = (approvalHash?: string, id = campaignId) => POST(new Request(url, {
			method: "POST", headers, body: JSON.stringify({ action: "send", submissionId: preview.id, approvalHash }),
		}), { params: Promise.resolve({ id: id.toString() }) });
		expect((await approve()).status).toBe(400);
		expect((await approve("0".repeat(64))).status).toBe(409);
		expect((await approve(preview.approvalHash, 9999n)).status).toBe(404);
		expect((await approve(preview.approvalHash)).status).toBe(201);
		expect((await approve(preview.approvalHash)).status).toBe(409);
		const [queued] = await MjpRepository.listQueuedSubmissions(deps.now!());
		expect(queued?.approvedFiling?.sha256).toBe(preview.approvalHash);
		expect(queued?.siteCount).toBe(2);
		expect(Buffer.from(await (await read()).arrayBuffer())).toEqual(downloaded);
	} finally {
		if (previous === undefined) delete process.env.OPERATOR_PASSWORD;
		else process.env.OPERATOR_PASSWORD = previous;
	}
});

test("previews have no effect on complaint coverage, retention requests or campaign counts", async () => {
	const { prepareMjpFiling, approveMjpFiling } = await import("./service");
	const { params, campaignId } = await campaign();
	const preview = await prepareMjpFiling({ ...params, caseReference: "Case 45", readerSafeId: undefined }, deps);
	const byId = async () => (await getCampaignOverview(campaignId))!;
	const before = await byId();
	expect(before.canPreparePreservation).toBe(false);
	expect(before.mjpSubmissions).toHaveLength(0);
	expect((await CampaignRepository.listCampaigns())[0]?.mjpSummary).toBeUndefined();
	expect(before.authorities.find((entry) => entry.id === params.authorityId)).toMatchObject({
		unreportedSiteCount: 2, reportedSiteCount: 0, filingPending: false, hasComplaint: false,
	});
	const approval = { id: BigInt(preview.id), approvalHash: preview.approvalHash!, campaignId };
	await expect(approveMjpFiling({ ...approval, manual: false }, deps)).rejects.toThrow("SAFE-ID");
	const filed = await approveMjpFiling({ ...approval, manual: true }, deps);
	expect(filed.remoteStatus).toBe("MANUAL");
	expect(filed.documents).toEqual(preview.documents);
	const after = await byId();
	expect(after.canPreparePreservation).toBe(true);
	expect(after.mjpSubmissions).toHaveLength(1);
	expect(after.authorities.find((entry) => entry.id === params.authorityId)?.reportedSiteCount).toBe(2);
});

test("a failed pre-send filing cannot be requeued after a manual replacement covered those sites", async () => {
	const { retryFailedMjpSubmission } = await import("./service");
	const { params } = await campaign();
	const queued = await submitCampaignViaMjp(params, deps);
	const id = BigInt(queued.id);
	const claim = (await MjpRepository.claimQueuedSubmission(id, deps.now!()))!;
	expect(await MjpRepository.settleDispatch(claim, { status: "failed", lastError: "Preflight stopped" }, deps.now!())).toBe(true);
	await recordManualMjpSubmission(params, deps);
	await expect(retryFailedMjpSubmission(id, deps)).rejects.toThrow("already");
	expect((await MjpRepository.getSubmission(id))?.status).toBe("failed");
	expect(await MjpRepository.claimQueuedSubmission(id, deps.now!())).toBeUndefined();
});

test("SENDING is pending until a positive receipt, a failed complaint cannot support a supplement", async () => {
	const { params, campaignId, add } = await campaign();
	const queued = await submitCampaignViaMjp(params, deps);
	const id = BigInt(queued.id);
	const now = deps.now!();
	const claim = (await MjpRepository.claimQueuedSubmission(id, now))!;
	expect(await MjpRepository.reserveSend(claim, "remote-123", now)).toBe(true);
	await MjpRepository.settleDispatch(claim, { status: "sent", remoteStatus: "SENDING", sentAt: now, lastError: null }, now);
	await add(3n);
	const outlook = async () => (await getCampaignOverview(campaignId))!.authorities.find((entry) => entry.id === params.authorityId);
	expect(await outlook()).toMatchObject({ reportedSiteCount: 0, unreportedSiteCount: 1, filingPending: true });
	const supplement = { ...params, kind: "supplement" } as const;
	await expect(submitCampaignViaMjp(supplement, deps)).rejects.toThrow("No complaint");
	await expect(prepareSupplement(campaignId, params.authorityId, deps)).rejects.toThrow("No complaint");
	await MjpRepository.recordReceipt(id, "remote-123", {
		remoteStatus: "FAILED", status: "failed", lastError: "Remote failure", receiptMeta: {},
	}, now);
	expect(await outlook()).toMatchObject({ reportedSiteCount: 0, unreportedSiteCount: 3, filingPending: false, hasComplaint: false });
	await expect(submitCampaignViaMjp(supplement, deps)).rejects.toThrow("No complaint");
});

async function emailedComplaint() {
	const fixture = await campaign();
	const { params, campaignId, add } = fixture;
	const complaint = await prepareComplaint(campaignId, params.authorityId, deps);
	await approveDraftedMail(complaint.id, { revision: complaint.draftRevision });
	await deliver(complaint.id);
	await add(3n);
	return {
		...fixture,
		bounce: () => AbuseRepository.transitionRouteStatus({
			routeId: complaint.id, from: "awaiting_provider_reply", to: "delivery_failed",
		}),
	};
}

test("a late email bounce stops an approved MJP supplement at final handoff", async () => {
	const { params, bounce } = await emailedComplaint();
	const queued = await submitCampaignViaMjp({ ...params, kind: "supplement" }, deps);
	const id = BigInt(queued.id);
	const now = deps.now!();
	const claim = (await MjpRepository.claimQueuedSubmission(id, now))!;
	expect(await bounce()).toBe(true);
	expect(await MjpRepository.reserveSend(claim, "should-never-send", now)).toBe(false);
	expect(await MjpRepository.getSubmission(id)).toMatchObject({ status: "paused", messageUuid: null });
});

for (const stage of ["approval", "delivery"] as const) {
	test(`a late complaint bounce prevents email supplement ${stage}`, async () => {
		const { params, campaignId, bounce } = await emailedComplaint();
		const supplement = await prepareSupplement(campaignId, params.authorityId, deps);
		const approve = () => approveDraftedMail(supplement.id, { revision: supplement.draftRevision });
		if (stage === "delivery") await approve();
		expect(await bounce()).toBe(true);
		if (stage === "approval") {
			await expect(approve()).rejects.toThrow("No complaint");
			expect(await sendJobs(supplement.id)).toHaveLength(0);
		} else {
			expect(await deliver(supplement.id)).toBe("");
			expect((await AbuseRepository.getRoute(supplement.id))?.status).toBe("canceled");
		}
	});
}

test("recipient verification and dispatch reject a mismatched directory result before uploading anything", async () => {
	const { lookupMjpRecipient } = await import("./service");
	const { generateTestRsaCert } = await import("./test_certs");
	const { params } = await campaign();
	const queued = await submitCampaignViaMjp(params, deps);
	await activeSession();
	const { certPem } = await generateTestRsaCert("Example");
	let uploads = 0;
	const mismatch: MjpServiceDependencies = {
		...deps,
		fetch: async (url, init) => {
			if (!url.toString().endsWith("/safe/account")) {
				uploads++;
				return new Response(null, { status: 204 });
			}
			const requested = JSON.parse(String(init?.body)) as { safeId: string };
			return Response.json({
				safeAccount: { safeId: requested.safeId === params.readerSafeId ? "TEST.OTHER" : requested.safeId, surname: "Example" },
				readerCertificate: certPem,
			});
		},
		resolvePartner: async (_id, name) => ({ kind: "sonstige", label: name }),
	};
	await expect(lookupMjpRecipient(params.readerSafeId, mismatch)).rejects.toThrow("SAFE-ID");
	expect(await dispatchMjpSubmission(BigInt(queued.id), mismatch)).toBe(false);
	expect((await MjpRepository.getSubmission(BigInt(queued.id)))?.status).toBe("paused");
	expect(uploads).toBe(0);
});

test("joined observations remain covered when the original case leaves the campaign", async () => {
	const { confirmedCase } = await import("../../campaign/test_sites");
	const { prepareMjpFiling } = await import("./service");
	const [owner] = await confirmedCase(100n, { url: "https://a.example.org/" });
	const [joiner] = await confirmedCase(101n, { url: "https://a.example.org/" }, { status: "collected" });
	const [b] = await confirmedCase(102n, { url: "https://b.example.net/" });
	expect(owner!.reportId).toBe(joiner!.reportId);
	for (const site of [owner!, joiner!, b!]) await CampaignRepository.recordIndicators(site, [kit("a".repeat(64))]);
	const campaignId = (await CampaignRepository.campaignForMember(owner!))!;
	const complaint = await prepareComplaint(campaignId, "by-zcb", deps);
	await approveDraftedMail(complaint.id, { revision: complaint.draftRevision });
	await deliver(complaint.id);
	expect((await getCampaignOverview(campaignId))!.mails[0]!.siteCount).toBe(2);

	await CampaignRepository.removeMember(owner!);
	const summary = (await getCampaignOverview(campaignId))!.authorities.find((entry) => entry.id === "by-zcb");
	expect(summary).toMatchObject({ reportedSiteCount: 2, unreportedSiteCount: 0 });
	await expect(prepareMjpFiling({ campaignId, authorityId: "by-zcb", kind: "supplement" }, deps)).rejects.toThrow("has received every site");
});

test("post-filing joined observation stays covered across email and MJP while a distinct report on the same submission stays new", async () => {
	const { confirmedCase } = await import("../../campaign/test_sites");
	const { validateAbuseReportRequest } = await import("../../abuse/contracts");
	const { websiteReportSubject } = await import("../../abuse/persistence/reports");
	const { prepareMjpFiling } = await import("./service");

	const [ownerA] = await confirmedCase(110n, { url: "https://post-join-a.example.org/" });
	const [ownerB] = await confirmedCase(111n, { url: "https://post-join-b.example.net/" });
	for (const site of [ownerA!, ownerB!]) await CampaignRepository.recordIndicators(site, [kit("c".repeat(64))]);
	const campaignId = (await CampaignRepository.campaignForMember(ownerA!))!;

	// Deliver both an email complaint (by-zcb) and a manual MJP complaint (by-zac) covering A+B.
	const emailComplaint = await prepareComplaint(campaignId, "by-zcb", deps);
	await approveDraftedMail(emailComplaint.id, { revision: emailComplaint.draftRevision });
	await deliver(emailComplaint.id);
	await recordManualMjpSubmission({ campaignId, authorityId: "by-zac", readerSafeId: "DE.TEST.ZAC", kind: "complaint" }, deps);

	// AFTER filing, join a new case to A's exact URL and reportId, then remove A's original member.
	const [postJoinA] = await confirmedCase(112n, { url: "https://post-join-a.example.org/" }, { status: "collected" });
	expect(postJoinA!.reportId).toBe(ownerA!.reportId);
	await CampaignRepository.recordIndicators(postJoinA!, [kit("c".repeat(64))]);
	await CampaignRepository.removeMember(ownerA!);

	const afterRemoval = (await getCampaignOverview(campaignId))!;
	for (const authorityId of ["by-zcb", "by-zac"] as const) {
		expect(afterRemoval.authorities.find((entry) => entry.id === authorityId)).toMatchObject({
			reportedSiteCount: 2, unreportedSiteCount: 0,
		});
		await expect(prepareMjpFiling({ campaignId, authorityId, kind: "supplement" }, deps)).rejects.toThrow("has received every site");
		await expect(prepareSupplement(campaignId, authorityId, deps)).rejects.toThrow("has received every site");
	}

	// A second distinct report on the SAME submission as B (111n) must NOT be conflated with B's report.
	const request = await validateAbuseReportRequest({
		targets: ["post-join-c.example.de"],
		allegationCategory: "phishing",
		description: "Second distinct site confirmed on submission 111.",
		observedUrls: [{ target: "post-join-c.example.de", urls: ["https://post-join-c.example.de/pay"] }],
	});
	const secondReport = await AbuseRepository.createReport({
		request, reporter: {}, submissionId: 111n, subject: websiteReportSubject("https://post-join-c.example.de/pay"),
	});
	const distinctOnSameSubmission = { submissionId: 111n, reportId: secondReport.reportId };
	await CampaignRepository.recordIndicators(distinctOnSameSubmission, [kit("c".repeat(64))]);

	const withNewReport = (await getCampaignOverview(campaignId))!;
	for (const authorityId of ["by-zcb", "by-zac"] as const) {
		expect(withNewReport.authorities.find((entry) => entry.id === authorityId)).toMatchObject({
			reportedSiteCount: 2, unreportedSiteCount: 1,
		});
	}
	const mjpSupplement = await prepareMjpFiling({ campaignId, authorityId: "by-zac", kind: "supplement" }, deps);
	expect(mjpSupplement.newSites).toEqual(["https://post-join-c.example.de/pay"]);
	const emailSupplement = await prepareSupplement(campaignId, "by-zcb", deps);
	expect(emailSupplement.resolutionSnapshot.memberKeys).toEqual([`111:${secondReport.reportId.toString()}`]);
});

test("changing the parent case reference blocks approval of an inherited supplement in MJP and email", async () => {
	const { prepareMjpFiling, approveMjpFiling, setMjpCaseReference } = await import("./service");
	const { setReferralCaseReference } = await import("../service");
	const { params, campaignId, add } = await campaign();

	// 1. MJP complaint filed with Case 123; supplement C prepared inheriting Case 123 (both omitted and matching UI default).
	const mjpComplaint = await recordManualMjpSubmission({ ...params, caseReference: "Case 123" }, deps);
	// Also file an email complaint on by-zac with Case 123.
	const emailComplaint = await prepareComplaint(campaignId, "by-zac", deps);
	await approveDraftedMail(emailComplaint.id, { revision: emailComplaint.draftRevision });
	await deliver(emailComplaint.id);
	await setReferralCaseReference(emailComplaint.id, "Case 123");

	await add(3n);
	const mjpInheritedOmitted = await prepareMjpFiling({ ...params, kind: "supplement" }, deps);
	const mjpInheritedMatched = await prepareMjpFiling({ ...params, kind: "supplement", caseReference: "Case 123" }, deps);
	expect(mjpInheritedOmitted.caseReference).toBe("Case 123");
	expect(mjpInheritedMatched.caseReference).toBe("Case 123");
	const emailSupplement = await prepareSupplement(campaignId, "by-zac", deps);

	// Correct parent case references to Case 456 before approval.
	await setMjpCaseReference(BigInt(mjpComplaint.id), "Case 456");
	await setReferralCaseReference(emailComplaint.id, "Case 456");

	await expect(approveMjpFiling({
		campaignId, id: BigInt(mjpInheritedOmitted.id), approvalHash: mjpInheritedOmitted.approvalHash!, manual: true,
	}, deps)).rejects.toThrow(/case reference|Aktenzeichen/i);
	await expect(approveMjpFiling({
		campaignId, id: BigInt(mjpInheritedMatched.id), approvalHash: mjpInheritedMatched.approvalHash!, manual: false,
	}, deps)).rejects.toThrow(/case reference|Aktenzeichen/i);
	await expect(approveDraftedMail(emailSupplement.id, { revision: emailSupplement.draftRevision })).rejects.toThrow(/case reference|Aktenzeichen/i);
	expect(await sendJobs(emailSupplement.id)).toHaveLength(0);

	// Fresh review picks up Case 456, approves cleanly, and leaves non-ambiguous history for supplement D.
	const fresh = await prepareMjpFiling({ ...params, kind: "supplement" }, deps);
	expect(fresh.caseReference).toBe("Case 456");
	const approved = await approveMjpFiling({ campaignId, id: BigInt(fresh.id), approvalHash: fresh.approvalHash!, manual: true }, deps);
	expect(approved.caseReference).toBe("Case 456");

	await add(4n);
	const supplementD = await prepareMjpFiling({ ...params, kind: "supplement" }, deps);
	expect(supplementD.caseReference).toBe("Case 456");
	expect(supplementD.newSites).toEqual(["https://case-4.example.de/login"]);

	// If a queued MJP supplement or approved email supplement already inherited Case 456 and parent changes before handoff, dispatch/delivery halts cleanly.
	const { discardDraftedMail } = await import("../../abuse/approval/drafted_mail");
	const queuedD = await approveMjpFiling({ campaignId, id: BigInt(supplementD.id), approvalHash: supplementD.approvalHash!, manual: false }, deps);
	expect(queuedD.status).toBe("queued");
	await discardDraftedMail(emailSupplement.id, emailSupplement.draftRevision);
	const freshEmailSupplement = await prepareSupplement(campaignId, "by-zac", deps);
	await approveDraftedMail(freshEmailSupplement.id, { revision: freshEmailSupplement.draftRevision });
	await setMjpCaseReference(BigInt(mjpComplaint.id), "Case 789");
	await setReferralCaseReference(emailComplaint.id, "Case 789");
	await activeSession();
	let requests = 0;
	expect(await dispatchMjpSubmission(BigInt(queuedD.id), { ...deps, fetch: async () => { requests++; throw new Error("No request expected"); } })).toBe(false);
	expect(requests).toBe(0);
	expect(await MjpRepository.getSubmission(BigInt(queuedD.id))).toMatchObject({ status: "paused", messageUuid: null });
	expect(await deliver(freshEmailSupplement.id)).toBe("");
	expect((await AbuseRepository.getRoute(freshEmailSupplement.id))?.status).toBe("canceled");
});

test("a supplement with an explicit operator case-reference override is allowed when the parent reference changes", async () => {
	const { prepareMjpFiling, approveMjpFiling, setMjpCaseReference } = await import("./service");
	const { params, campaignId, add } = await campaign();

	const mjpComplaint = await recordManualMjpSubmission({ ...params, caseReference: "Case 123" }, deps);
	await add(3n);
	const overridden = await prepareMjpFiling({ ...params, kind: "supplement", caseReference: "Case 999" }, deps);
	expect(overridden.caseReference).toBe("Case 999");

	await setMjpCaseReference(BigInt(mjpComplaint.id), "Case 456");
	const approved = await approveMjpFiling({
		campaignId, id: BigInt(overridden.id), approvalHash: overridden.approvalHash!, manual: true,
	}, deps);
	expect(approved.status).toBe("sent");
	expect(approved.caseReference).toBe("Case 999");
});

test("a split group linked by a prior supplement retains the complaint and files only D", async () => {
	const { params, add, campaignId, memberOf } = await campaign();
	await recordManualMjpSubmission({ ...params, caseReference: "Case 123" }, deps);
	await add(3n);
	await recordManualMjpSubmission({ ...params, kind: "supplement" }, deps);
	await add(4n);
	for (const id of [3n, 4n]) await CampaignRepository.recordIndicators(memberOf(id), [kit("b".repeat(64))]);
	const split = (await CampaignRepository.campaignForMember(memberOf(3n)))!;
	expect(split).not.toBe(campaignId);
	expect(await CampaignRepository.campaignForMember(memberOf(4n))).toBe(split);
	const summary = (await getCampaignOverview(split))!.authorities.find((entry) => entry.id === params.authorityId);
	expect(summary).toMatchObject({ hasComplaint: true, caseReference: "Case 123", reportedSiteCount: 1, unreportedSiteCount: 1 });
	await expect(prepareComplaint(split, params.authorityId, deps)).rejects.toThrow("already");
	const submission = await submitCampaignViaMjp({ ...params, campaignId: split, kind: "supplement" }, deps);
	expect(submission.newSites).toEqual(["https://case-4.example.de/login"]);
	expect(submission.caseReference).toBe("Case 123");
});

test("maintenance releases abandoned, unapproved review files without touching approved copies", async () => {
	const { prepareMjpFiling } = await import("./service");
	const { runMjpWorkerTick } = await import("./worker");
	const { approveMjpFiling } = await import("./service");
	const { params, campaignId } = await campaign();
	const preview = await prepareMjpFiling(params, deps);
	const queued = await submitCampaignViaMjp(params, deps);
	await runMjpWorkerTick({ ...deps, now: () => new Date("2026-12-01T10:01:00Z") });
	expect((await MjpRepository.getSubmission(BigInt(preview.id)))?.status).toBe("prepared");
	await runMjpWorkerTick({ ...deps, now: () => new Date("2026-12-09T10:01:00Z") });
	expect(await MjpRepository.getSubmission(BigInt(preview.id))).toBeUndefined();
	await expect(approveMjpFiling({
		campaignId, id: BigInt(preview.id), approvalHash: preview.approvalHash!, manual: true,
	}, deps)).rejects.toThrow("no longer");
	expect((await MjpRepository.getSubmission(BigInt(queued.id)))?.status).toBe("queued");
	expect((await MjpRepository.readApprovedPdf(BigInt(queued.id), "complaint")).sha256).toBe(queued.documents[0]!.sha256);
});

test("the operator can release their exact offline approval only until a worker acquires it", async () => {
	const { params } = await campaign();
	const queued = await submitCampaignViaMjp(params, deps);
	const id = BigInt(queued.id);
	const cancel = (hash: string) => MjpRepository.cancelQueued(id, hash);
	await expect(cancel("0".repeat(64))).rejects.toThrow("changed");
	expect((await cancel(queued.approvalHash!)).status).toBe("discarded");
	expect(await MjpRepository.claimQueuedSubmission(id, deps.now!())).toBeUndefined();
	await expect(cancel(queued.approvalHash!)).rejects.toThrow("changed");

	const replacement = await submitCampaignViaMjp({ ...params, readerSafeId: "DE.NEW" }, deps);
	const newId = BigInt(replacement.id);
	expect((await MjpRepository.claimQueuedSubmission(newId, deps.now!()))?.status).toBe("sending");
	await expect(MjpRepository.cancelQueued(newId, replacement.approvalHash!)).rejects.toThrow("changed");
	expect((await MjpRepository.getSubmission(newId))?.status).toBe("sending");
});

test("an email send claim validates its complaint again under the write lock", async () => {
	const { params, campaignId, bounce } = await emailedComplaint();
	const supplement = await prepareSupplement(campaignId, params.authorityId, deps);
	await approveDraftedMail(supplement.id, { revision: supplement.draftRevision });
	expect(await bounce()).toBe(true);
	const delivery = await AbuseRepository.beginEmailDelivery({
		routeId: supplement.id, correlationKey: "test-withdrawn", providerPayload: { source: "fixture" },
	});
	expect(delivery).toBeUndefined();
	expect((await AbuseRepository.getRoute(supplement.id))?.status).toBe("canceled");
	expect(await AbuseRepository.getProviderRunByCorrelationKey("test-withdrawn")).toBeUndefined();
});
