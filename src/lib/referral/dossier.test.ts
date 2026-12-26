import { expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader } from "@zip.js/zip.js";
import { AbuseRepository } from "../abuse/repository";
import { abuseEvents, abuseMailMessages } from "../abuse/schema";
import { campaignFixtures, kit } from "../campaign/mail_testing";
import { memberKey } from "../campaign/members";
import { getPublicCampaign } from "../campaign/public_view";
import { CampaignRepository } from "../campaign/repository";
import { confirmedCase } from "../campaign/test_sites";
import { getDb } from "../db";
import { blobFilePath } from "../db/blobs";
import { ArtifactsEntity } from "../db/entities/artifacts";
import { generateId } from "../db/ids";
import { useTemporaryDatabase } from "../db/test_helpers";
import { recordSiteCheck } from "../liveness/repository";
import { dossierArchive } from "./archive";
import { dossierText, siteAnalysisText } from "./archive_text";
import { authorityById } from "./authorities";
import { buildDossier } from "./dossier";
import { complaintDraft } from "./drafts";

useTemporaryDatabase();

test("the time a provider run started never qualifies an undelivered route for a preservation notice", async () => {
	const { reportedSite, memberOf } = campaignFixtures();
	await reportedSite(4n, "refusal.example.org");
	const member = memberOf(4n);
	const campaignId = (await CampaignRepository.recordIndicators(member, [kit("a".repeat(64))]))!;
	const [target] = await AbuseRepository.listTargets(member.reportId);
	const route = await AbuseRepository.upsertResolvedRoute(target!.id, {
		routeKey: "email:abuse@example.net", providerRegistryKey: "email:example.net", providerDisplayName: "Example Host",
		routeType: "email", verifiedEmail: "abuse@example.net", resolverProvenance: { source: "test" }, resolutionSnapshot: {}, status: "verified",
	});
	const delivery = await AbuseRepository.beginEmailDelivery({ routeId: route.id, providerPayload: {}, correlationKey: "test-refusal" });
	const report = async () => (await buildDossier(campaignId)).sites[0]!.reports[0]!;
	expect((await report()).reportedAt).toBeUndefined();
	await AbuseRepository.settleEmailDelivery({ runId: delivery!.run.id, expectedRunStatus: "starting", expectedRouteStatus: "running", outcome: "failed" });
	expect((await report()).reportedAt).toBeUndefined();
});

test("a missing capture on disk stays traceable and does not hide another case's same-named evidence", async () => {
	const members = [];
	for (const submissionId of [1n, 2n]) {
		const [source] = await confirmedCase(submissionId, { url: "https://capture.example.org/missing" });
		await ArtifactsEntity.saveBuffer({ submissionId, name: "website.png", kind: "website_png", buffer: Buffer.from(`image ${submissionId}`) });
		await CampaignRepository.recordIndicators(source!, [kit("a".repeat(64))]);
		members.push(source!);
	}
	const dossier = await buildDossier((await CampaignRepository.campaignForMember(members[0]!))!);
	const [site] = dossier.sites;
	unlinkSync(blobFilePath(site!.evidence[0]!.sha256));
	const archive = await new Response(dossierArchive(dossier)).bytes();
	const reader = new ZipReader(new Uint8ArrayReader(archive));
	try {
		const files = new Map((await reader.getEntries()).filter((entry) => !entry.directory).map((entry) => [entry.filename, entry]));
		const contents = async (path: string) => Buffer.from(await files.get(path)!.getData!(new Uint8ArrayWriter())).toString();
		const path = (submission: number) => `evidence/001-capture.example.org/case-${submission}-${site!.reportId}/website.png`;
		expect(await contents("missing-files.txt")).toContain(`${path(1)}: no longer stored`);
		expect(await contents(path(2))).toBe("image 2");
		expect(files.has(path(1))).toBeFalse();
	} finally {
		await reader.close();
	}
});

async function connectedSites() {
	const [a] = await confirmedCase(1n, { url: "https://a.example.org/" });
	const [b] = await confirmedCase(2n, { url: "https://b.example.net/" });
	const [c] = await confirmedCase(3n, { url: "https://c.example.com/" });
	const page = { ...kit("a".repeat(64)), evidence: { fileKind: "page_structure", tags: 27 } };
	const account = { kind: "ad_account" as const, value: "x-account:123", links: true, evidence: {} };
	const address = { kind: "origin_ip" as const, value: "192.0.2.1", links: false, evidence: {} };
	await CampaignRepository.recordIndicators(a!, [page, address]);
	await CampaignRepository.recordIndicators(b!, [page, account]);
	return (await CampaignRepository.recordIndicators(c!, [account, address]))!;
}

test("the public technical record identifies the supporting cases of each match separately from infrastructure context", async () => {
	const campaign = await getPublicCampaign(await connectedSites());
	const { explanation, indicators } = campaign!.technical;
	expect(explanation.en).toContain("connected indirectly through b.example.net");
	expect(explanation.de).toContain("über b.example.net mittelbar verbunden");
	expect(indicators.map((item) => [item.kind, item.scope, item.sources.map((row) => row.submissionId)])).toEqual([
		["kit_fingerprint", "direct", ["1", "2"]],
		["ad_account", "direct", ["2", "3"]],
		["origin_ip", "context", ["1", "3"]],
	]);
});

test("a stored claim of common ownership cannot override the evidence shown by the public campaign", async () => {
	const id = await connectedSites();
	await CampaignRepository.saveDescription(id, {
		title: "Same operator runs every page", summary: "The same operator runs them all because they share a page template.", siteCount: 3,
	});
	const view = (await getPublicCampaign(id))!;
	expect(view.title).not.toContain("Same operator");
	expect(view.summary).not.toContain("same operator");
	expect(view.technical.explanation.en).toContain("connected indirectly");
});

test("the archive and complaint show the actual two matches and distinguish a lead from proof of identity", async () => {
	const dossier = await buildDossier(await connectedSites());
	const english = dossierText(dossier);
	const german = complaintDraft({
		dossier, authority: authorityById("by-zcb")!, caseTag: "PS-12345678",
		complainant: { name: "Test", addressLines: ["Musterstraße 1", "80331 München"] },
	}).body;
	expect(english).toContain("a.example.org and c.example.com are connected indirectly through b.example.net");
	expect(english).toContain("do not establish common control");
	expect(german).toContain("a.example.org und c.example.com sind über b.example.net mittelbar verbunden");
	expect(german).toContain("gemeinsame Kontrolle ist damit nicht belegt");
	expect(german).not.toContain("von denselben Tätern betrieben");
	expect(german).toContain("Werbekonto x-account:123");
	expect(german).toContain("Seitenvorlage");
});

test("a later report retains correspondence from a previous suspension and counts joined reports once", async () => {
	const { reportedSite, memberOf } = campaignFixtures();
	const host = "revival.example.org";
	const url = `https://${host}/login`;
	const previous = { SMTP_FROM: process.env.SMTP_FROM, REPLY_DOMAIN: process.env.REPLY_DOMAIN };
	try {
		process.env.SMTP_FROM = "support@example.net";
		process.env.REPLY_DOMAIN = "example.net";
		await reportedSite(20n, host, "abuse@example.org");
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
	const first = memberOf(20n);
	const [joined] = await confirmedCase(21n, { url });
	expect(joined!.reportId).toBe(first.reportId);
	const [target] = await AbuseRepository.listTargets(first.reportId);
	await recordSiteCheck({ reportId: first.reportId, targetId: target!.id }, {
		url, state: "host_suspended", resolvedAddresses: [], domainStatuses: [], checkedAt: new Date(),
	});
	const [latest] = await confirmedCase(22n, { url });
	expect(latest!.reportId).not.toBe(first.reportId);
	for (const source of [first, joined!, latest!]) await CampaignRepository.recordIndicators(source, [kit("a".repeat(64))]);
	const dossier = await buildDossier((await CampaignRepository.campaignForMember(latest!))!);
	expect(dossier.sites).toHaveLength(1);
	expect(dossier.sites[0]!.key).toBe(memberKey(latest!));
	expect(dossier.sites[0]!.reports.map((route) => route.contact)).toEqual(["abuse@example.org"]);
	expect(dossier.sites[0]!.correspondence.map((mail) => mail.reportId)).toEqual([String(first.reportId)]);
});

test("one site retains the exact case, date, evidence and indicator values of every observation, including a joined case", async () => {
	const [owner] = await confirmedCase(10n, { url: "https://capture.example.org/first" });
	const [joined] = await confirmedCase(11n, { url: "https://capture.example.org/second" });
	expect(joined!.reportId).toBe(owner!.reportId);
	const first = await ArtifactsEntity.saveBuffer({ submissionId: 10n, name: "website.png", kind: "website_png", buffer: Buffer.from("first capture") });
	const second = await ArtifactsEntity.saveBuffer({ submissionId: 11n, name: "website.png", kind: "website_png", buffer: Buffer.from("second capture") });
	const indicator = (handle: string) => ({
		kind: "ad_account" as const, value: "x-account:100", links: true, evidence: { handle },
	});
	await CampaignRepository.recordIndicators(owner!, [indicator("first")]);
	const campaign = await CampaignRepository.recordIndicators(joined!, [indicator("renamed"), { kind: "ad_pixel", value: "x-pixel:new", links: true, evidence: {} }]);
	const dossier = await buildDossier(campaign!);

	expect(dossier.sites).toHaveLength(1);
	const [site] = dossier.sites;
	expect(site!.memberKeys).toEqual([memberKey(owner!), memberKey(joined!)]);
	expect(site!.evidence.map((file) => file.artifactId)).toEqual([String(first), String(second)]);
	expect(site!.observations).toMatchObject([
		{ key: memberKey(owner!), url: "https://capture.example.org/first", artifactIds: [String(first)], indicators: [{ value: "x-account:100", evidence: { handle: "first" } }] },
		{ key: memberKey(joined!), url: "https://capture.example.org/second", artifactIds: [String(second)], indicators: [{ value: "x-account:100", evidence: { handle: "renamed" } }, { value: "x-pixel:new" }] },
	]);
	for (const source of site!.observations) {
		expect(Date.parse(source.caseCreatedAt)).toBeFinite();
		for (const indicator of source.indicators) expect(Date.parse(indicator.recordedAt)).toBeFinite();
	}
	expect(dossier.indicators.find((indicator) => indicator.kind === "ad_account")?.sites).toEqual(["https://capture.example.org/first"]);
	const view = (await getPublicCampaign(campaign!))!;
	expect(view.sites[0]!.evidence.map((file) => [file.observationKey, file.url])).toEqual([
		[memberKey(owner!), `/api/artifacts/${first}`],
		[memberKey(joined!), `/api/artifacts/${second}`],
	]);
	expect(view.technical.indicators.find((item) => item.kind === "ad_account")).toMatchObject({
		scope: "single", sources: [{ submissionId: "10" }, { submissionId: "11" }],
	});
	// The original case still illustrates the walk. The newer file is evidence for its own case.
	expect(view.sites[0]!.screenshotUrl).toBe(`/api/artifacts/${first}`);
});

test("buildDossier maps rejected and not_monitored outcomes to provider_rejected instead of keeping stale submitted status", async () => {
	const { reportedSite, memberOf } = campaignFixtures();
	await reportedSite(30n, "rejected-form.example.org");
	const member = memberOf(30n);
	const campaignId = (await CampaignRepository.recordIndicators(member, [kit("b".repeat(64))]))!;
	const [target] = await AbuseRepository.listTargets(member.reportId);
	const formRoute = await AbuseRepository.upsertResolvedRoute(target!.id, {
		routeKey: "provider_submission:example-host", providerRegistryKey: "provider:example-host", providerDisplayName: "Example Host",
		routeType: "provider_submission", resolverProvenance: { source: "test" }, resolutionSnapshot: {}, status: "submitted",
	});
	const emailRoute = await AbuseRepository.upsertResolvedRoute(target!.id, {
		routeKey: "email:unmonitored@example.net", providerRegistryKey: "email:example.net", providerDisplayName: "Unmonitored Host",
		routeType: "email", verifiedEmail: "unmonitored@example.net", resolverProvenance: { source: "test" }, resolutionSnapshot: {}, status: "awaiting_provider_reply",
	});
	const db = await getDb();
	const filedAt = new Date("2026-11-10T09:00:00.000Z");
	const repliedAt = new Date("2026-11-10T11:00:00.000Z");
	db.insert(abuseEvents).values([
		{ id: generateId(), reportId: member.reportId, routeId: formRoute.id, eventType: "route.status_changed", data: { to: "submitted" }, createdAt: filedAt },
		{ id: generateId(), reportId: member.reportId, routeId: emailRoute.id, eventType: "route.status_changed", data: { to: "awaiting_provider_reply" }, createdAt: filedAt },
	]).run();
	db.insert(abuseMailMessages).values([
		{ id: generateId(), reportId: member.reportId, routeId: formRoute.id, kind: "provider_api", direction: "inbound", status: "received", classification: "rejected", occurredAt: repliedAt },
		{ id: generateId(), reportId: member.reportId, routeId: emailRoute.id, kind: "report", direction: "outbound", status: "sent", occurredAt: filedAt },
		{ id: generateId(), reportId: member.reportId, routeId: emailRoute.id, kind: "reply", direction: "inbound", status: "received", classification: "not_monitored", occurredAt: repliedAt },
	]).run();

	const dossier = await buildDossier(campaignId);
	const reports = dossier.sites[0]!.reports;
	const form = reports.find((entry) => entry.routeId === formRoute.id.toString())!;
	const email = reports.find((entry) => entry.routeId === emailRoute.id.toString())!;
	expect(form.status).toBe("provider_rejected");
	expect(email.status).toBe("provider_rejected");

	const analysis = siteAnalysisText(dossier.sites[0]!);
	expect(analysis).toContain("Example Host: reported 2026-11-10 09:00 UTC, rejected by the provider");
	expect(analysis).toContain("Unmonitored Host <unmonitored@example.net>: reported 2026-11-10 09:00 UTC, rejected by the provider");
	expect(analysis).not.toContain("accepted");

	const complaint = complaintDraft({
		dossier, authority: authorityById("by-zcb")!, caseTag: "PS-12345678",
		complainant: { name: "Test", addressLines: ["Musterstraße 1", "80331 München"] },
	}).body;
	expect(complaint).toContain("vom Anbieter abgelehnt");
	expect(complaint).not.toContain("eingegangen");
});

test("buildDossier never claims submitted when routeOutcomeOf says delivery was not established", async () => {
	const { reportedSite, memberOf } = campaignFixtures();
	await reportedSite(31n, "undelivered-stale.example.org");
	const member = memberOf(31n);
	const campaignId = (await CampaignRepository.recordIndicators(member, [kit("c".repeat(64))]))!;
	const [target] = await AbuseRepository.listTargets(member.reportId);
	const staleRoute = await AbuseRepository.upsertResolvedRoute(target!.id, {
		routeKey: "provider_submission:stale-host", providerRegistryKey: "provider:stale-host", providerDisplayName: "Stale Host",
		routeType: "provider_submission", resolverProvenance: { source: "test" }, resolutionSnapshot: {}, status: "submitted",
	});
	const db = await getDb();
	db.insert(abuseEvents).values({
		id: generateId(), reportId: member.reportId, routeId: staleRoute.id, eventType: "route.status_changed", data: { to: "running" }, createdAt: new Date("2026-11-10T09:00:00.000Z"),
	}).run();

	const dossier = await buildDossier(campaignId);
	const report = dossier.sites[0]!.reports.find((entry) => entry.routeId === staleRoute.id.toString())!;
	expect(report.reportedAt).toBeUndefined();
	expect(report.status).toBe("delivery_failed");
	expect(siteAnalysisText(dossier.sites[0]!)).toContain("Stale Host: not delivered");
});

test("buildDossier maps needs_more_information, no_decision, and no_reply delivered verdicts away from stale non-delivered rawStatus", async () => {
	const { reportedSite, memberOf } = campaignFixtures();
	await reportedSite(32n, "stale-delivered-verdicts.example.org");
	const member = memberOf(32n);
	const campaignId = (await CampaignRepository.recordIndicators(member, [kit("d".repeat(64))]))!;
	const [target] = await AbuseRepository.listTargets(member.reportId);

	const needsInfoEmail = await AbuseRepository.upsertResolvedRoute(target!.id, {
		routeKey: "email:info@example.net", providerRegistryKey: "email:info.example.net", providerDisplayName: "Info Host",
		routeType: "email", verifiedEmail: "info@example.net", resolverProvenance: { source: "test" }, resolutionSnapshot: {}, status: "failed",
	});
	const noDecisionEmail = await AbuseRepository.upsertResolvedRoute(target!.id, {
		routeKey: "email:amb@example.net", providerRegistryKey: "email:amb.example.net", providerDisplayName: "Amb Host",
		routeType: "email", verifiedEmail: "amb@example.net", resolverProvenance: { source: "test" }, resolutionSnapshot: {}, status: "failed",
	});
	const noReplyEmail = await AbuseRepository.upsertResolvedRoute(target!.id, {
		routeKey: "email:noreply@example.net", providerRegistryKey: "email:noreply.example.net", providerDisplayName: "NoReply Email Host",
		routeType: "email", verifiedEmail: "noreply@example.net", resolverProvenance: { source: "test" }, resolutionSnapshot: {}, status: "failed",
	});
	const noReplyForm = await AbuseRepository.upsertResolvedRoute(target!.id, {
		routeKey: "provider_submission:form-noreply", providerRegistryKey: "provider:form-noreply", providerDisplayName: "Form Host",
		routeType: "provider_submission", resolverProvenance: { source: "test" }, resolutionSnapshot: {}, status: "failed",
	});

	const db = await getDb();
	const filedAt = new Date("2026-11-11T09:00:00.000Z");
	const repliedAt = new Date("2026-11-11T10:00:00.000Z");
	db.insert(abuseEvents).values([
		{ id: generateId(), reportId: member.reportId, routeId: noReplyForm.id, eventType: "route.status_changed", data: { to: "submitted" }, createdAt: filedAt },
	]).run();
	db.insert(abuseMailMessages).values([
		{ id: generateId(), reportId: member.reportId, routeId: needsInfoEmail.id, kind: "report", direction: "outbound", status: "sent", occurredAt: filedAt },
		{ id: generateId(), reportId: member.reportId, routeId: needsInfoEmail.id, kind: "reply", direction: "inbound", status: "received", classification: "needs_more_information", occurredAt: repliedAt },
		{ id: generateId(), reportId: member.reportId, routeId: noDecisionEmail.id, kind: "report", direction: "outbound", status: "sent", occurredAt: filedAt },
		{ id: generateId(), reportId: member.reportId, routeId: noDecisionEmail.id, kind: "reply", direction: "inbound", status: "received", classification: "ambiguous", occurredAt: repliedAt },
		{ id: generateId(), reportId: member.reportId, routeId: noReplyEmail.id, kind: "report", direction: "outbound", status: "sent", occurredAt: filedAt },
	]).run();

	const dossier = await buildDossier(campaignId);
	const reports = dossier.sites[0]!.reports;
	expect(reports.find((entry) => entry.routeId === needsInfoEmail.id.toString())?.status).toBe("acknowledged");
	expect(reports.find((entry) => entry.routeId === noDecisionEmail.id.toString())?.status).toBe("awaiting_provider_reply");
	expect(reports.find((entry) => entry.routeId === noReplyEmail.id.toString())?.status).toBe("awaiting_provider_reply");
	expect(reports.find((entry) => entry.routeId === noReplyForm.id.toString())?.status).toBe("submitted");
});

test("buildDossier omits raw MIME artifacts for pending and failed outbound mail while keeping sent outbound and inbound raw MIME", async () => {
	const { reportedSite, memberOf } = campaignFixtures();
	await reportedSite(33n, "pending-raw-mail.example.org");
	const member = memberOf(33n);
	const campaignId = (await CampaignRepository.recordIndicators(member, [kit("e".repeat(64))]))!;
	const [target] = await AbuseRepository.listTargets(member.reportId);
	const route = await AbuseRepository.upsertResolvedRoute(target!.id, {
		routeKey: "email:abuse@pending-host.example.net",
		providerRegistryKey: "email:pending-host.example.net",
		providerDisplayName: "Pending Host",
		routeType: "email",
		verifiedEmail: "abuse@pending-host.example.net",
		resolverProvenance: { source: "test" },
		resolutionSnapshot: {},
		status: "unknown_external_state",
	});
	const pendingArtifactId = await AbuseRepository.saveArtifact({
		reportId: member.reportId,
		routeId: route.id,
		name: "outbound-abuse-0123456789abcdef01234567@example.net.eml",
		kind: "outbound_mail_mime",
		mimeType: "message/rfc822",
		buffer: Buffer.from("From: support@example.net\r\nReply-To: abuse-0123456789abcdef01234567@example.net\r\n\r\nPending body"),
	});
	const failedArtifactId = await AbuseRepository.saveArtifact({
		reportId: member.reportId,
		routeId: route.id,
		name: "outbound-abuse-fedcba9876543210fedcba98@example.net.eml",
		kind: "outbound_mail_mime",
		mimeType: "message/rfc822",
		buffer: Buffer.from("From: support@example.net\r\nReply-To: abuse-fedcba9876543210fedcba98@example.net\r\n\r\nFailed body"),
	});
	const sentArtifactId = await AbuseRepository.saveArtifact({
		reportId: member.reportId,
		routeId: route.id,
		name: "outbound-abuse-aaaaaaaaaaaaaaaaaaaaaaaa@example.net.eml",
		kind: "outbound_mail_mime",
		mimeType: "message/rfc822",
		buffer: Buffer.from("From: support@example.net\r\n\r\nSent body"),
	});
	const inboundArtifactId = await AbuseRepository.saveArtifact({
		reportId: member.reportId,
		routeId: route.id,
		name: "reply.eml",
		kind: "inbound_mail_mime",
		mimeType: "message/rfc822",
		buffer: Buffer.from("From: abuse@pending-host.example.net\r\n\r\nReply body"),
	});
	const db = await getDb();
	db.insert(abuseMailMessages).values([
		{
			id: generateId(), reportId: member.reportId, routeId: route.id, kind: "report", direction: "outbound", status: "pending",
			toAddresses: ["abuse@pending-host.example.net"], subject: "Pending report", textBody: "Pending body", rawArtifactId: pendingArtifactId,
			occurredAt: new Date("2026-11-12T09:00:00.000Z"),
		},
		{
			id: generateId(), reportId: member.reportId, routeId: route.id, kind: "report", direction: "outbound", status: "failed",
			toAddresses: ["abuse@pending-host.example.net"], subject: "Failed report", textBody: "Failed body", rawArtifactId: failedArtifactId,
			occurredAt: new Date("2026-11-12T09:01:00.000Z"),
		},
		{
			id: generateId(), reportId: member.reportId, routeId: route.id, kind: "report", direction: "outbound", status: "sent",
			toAddresses: ["abuse@pending-host.example.net"], subject: "Sent report", textBody: "Sent body", rawArtifactId: sentArtifactId,
			occurredAt: new Date("2026-11-12T09:02:00.000Z"),
		},
		{
			id: generateId(), reportId: member.reportId, routeId: route.id, kind: "reply", direction: "inbound", status: "received",
			toAddresses: ["support@example.net"], subject: "Re: Sent report", textBody: "Reply body", rawArtifactId: inboundArtifactId,
			occurredAt: new Date("2026-11-12T09:03:00.000Z"),
		},
	]).run();

	const dossier = await buildDossier(campaignId);
	const mails = dossier.sites[0]!.correspondence;
	expect(mails.find((mail) => mail.subject === "Pending report")).toMatchObject({ status: "pending", text: "Pending body" });
	expect(mails.find((mail) => mail.subject === "Pending report")?.raw).toBeUndefined();
	expect(mails.find((mail) => mail.subject === "Failed report")).toMatchObject({ status: "failed", text: "Failed body" });
	expect(mails.find((mail) => mail.subject === "Failed report")?.raw).toBeUndefined();
	expect(mails.find((mail) => mail.subject === "Sent report")?.raw?.artifactId).toBe(sentArtifactId.toString());
	expect(mails.find((mail) => mail.subject === "Re: Sent report")?.raw?.artifactId).toBe(inboundArtifactId.toString());
});
