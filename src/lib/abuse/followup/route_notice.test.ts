import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { getDb } from "@/lib/db";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { asRecord } from "@/lib/util/values";
import { abuseProviderRuns } from "../schema";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { seedTrylevoReports } from "@/lib/submissions/trylevo_reports.fixtures";
import { recordingSend, routeOf } from "../host_move/report.fixtures";
import { getProviderSubmissionProvider } from "../providers";
import type { DecisionAnswer } from "../providers/submission_contracts";
import { AbuseRepository } from "../repository";
import { sendOperatorFollowUp, sendRouteNotice } from "./route_notice";

useTemporaryDatabase();

const CASE = 384401854580134038n;
const PNG = { filename: "recheck.png", mimeType: "image/png", content: Buffer.from("png") };

async function seed() {
	await SubmissionsEntity.create({ id: CASE, kind: "website", data: { kind: "website", website: { url: "https://trylevo.app/" } }, dedupeKey: "website-trylevo.app", status: "reported" });
	return seedTrylevoReports(CASE);
}

/** Netcraft's issue report and Eranet's supplement form, recorded instead of filed. */
function recordingForms() {
	const filed: Array<{ channel: string; answer: DecisionAnswer }> = [];
	const providerFor = ((key: string) => {
		const provider = getProviderSubmissionProvider(key);
		if (!provider?.noticeChannel || provider.noticeChannel.kind !== "form") return provider;
		const channel = provider.noticeChannel;
		return { ...provider, noticeChannel: { ...channel, submit: async (answer: DecisionAnswer, markSending: () => Promise<void>) => { await markSending(); filed.push({ channel: channel.name, answer }); } } };
	}) as typeof getProviderSubmissionProvider;
	return { filed, providerFor };
}

describe("an operator's follow-up on a route", () => {
	test("answers Netcraft's decision through its issue report, once, and records it on the case; a dry run only says where it would go", async () => {
		const { site } = await seed();
		const netcraft = await routeOf(site.reportId, "netcraft");
		const { filed, providerFor } = recordingForms();
		const request = { routeId: netcraft.id, summary: "Asked Netcraft to look again.", body: "Hello Netcraft,\n\nThe page still serves the kit.", decisionState: "no threats" };

		expect(await sendOperatorFollowUp({ ...request, dryRun: true }, { providerFor })).toEqual({ status: "would_send", to: "Netcraft's issue report", subject: "Additional evidence for report B7nnhdCJv4yA4vbQKULKY9Uyns6TakMs", channel: "form" });
		expect(filed).toHaveLength(0);

		expect(await sendOperatorFollowUp(request, { providerFor })).toMatchObject({ status: "sent", to: "Netcraft's issue report" });
		expect(filed.map(({ answer }) => ({ receipt: answer.confirmationId, urls: answer.reportedUrls }))).toEqual([{ receipt: "B7nnhdCJv4yA4vbQKULKY9Uyns6TakMs", urls: ["https://trylevo.app/"] }]);
		const recorded = (await AbuseRepository.listEvents(site.reportId)).filter((event) => event.eventType === "provider_decision.followed_up");
		expect(recorded.map((event) => event.data)).toEqual([{ state: "no threats", detail: null, confirmationId: "B7nnhdCJv4yA4vbQKULKY9Uyns6TakMs", to: "Netcraft's issue report", summary: "Asked Netcraft to look again.", messageId: expect.any(String) }]);

		expect(await sendOperatorFollowUp(request, { providerFor })).toEqual({ status: "already_sent" });
		expect(filed).toHaveLength(1);
	});

	test("a mail route is answered in its report's thread, under the operator's subject only on a provider's own channel", async () => {
		const { site } = await seed();
		const host = await routeOf(site.reportId, "origin-host-email");
		const cloudflare = await routeOf(site.reportId, "cloudflare");
		const { send, sent } = recordingSend();
		await sendOperatorFollowUp({ routeId: host.id, summary: "Told the host.", body: "Still up.", subject: "ignored in a thread" }, { send, now: () => new Date("2026-12-01T00:00:00Z") });
		await sendOperatorFollowUp({ routeId: cloudflare.id, summary: "Told Cloudflare.", body: "Still up.", subject: "[983629f3ca31bae5] Still up" }, { send });
		expect(sent.map((mail) => ({ to: mail.recipient, subject: mail.subject, key: mail.correlationKey }))).toEqual([
			{ to: "abuse-ams@v-sys.org", subject: expect.stringMatching(/^Re: \[Phishing Support\]/), key: `follow-up:${host.id}:2026-12-01T00:00:00.000Z` },
			{ to: "abusereply@cloudflare.com", subject: "[983629f3ca31bae5] Still up", key: expect.stringMatching(new RegExp(`^follow-up:${cloudflare.id}:`)) },
		]);
		expect((await AbuseRepository.listEvents(site.reportId)).filter((event) => event.eventType === "route.follow_up_sent")).toHaveLength(2);
	});

	test("a form that needs a file takes no text-only notice; the same notice with a screenshot goes", async () => {
		const { payloadHost } = await seed();
		const eranet = await routeOf(payloadHost.reportId, "eranet");
		const { filed, providerFor } = recordingForms();
		expect(await sendRouteNotice(eranet, { body: "Still up.", attachments: [], correlationKey: "test:eranet" }, { providerFor })).toEqual({ status: "no_channel" });
		expect(await sendRouteNotice(eranet, { body: "Still up.", attachments: [PNG], correlationKey: "test:eranet" }, { providerFor })).toMatchObject({ status: "sent", to: "Eranet's supplement form" });
		expect(filed.map(({ answer }) => answer.attachments.map((file) => file.filename))).toEqual([["recheck.png"]]);
	});

	test("GNAME's supplement form is unavailable until an inbound email supplies a token link, then forwards inboundMessages", async () => {
		const { site } = await seed();
		const [target] = await AbuseRepository.listTargets(site.reportId);
		const gname = await AbuseRepository.upsertResolvedRoute(target!.id, {
			routeKey: "provider_submission:gname",
			providerRegistryKey: "gname",
			providerDisplayName: "GNAME Abuse Complaint",
			routeType: "provider_submission",
			resolverProvenance: { source: "test" },
			resolutionSnapshot: { source: "test" },
			status: "verified",
		});
		const run = await AbuseRepository.createProviderRun({ routeId: gname.id, providerPayload: {}, correlationKey: `gname:${gname.id.toString()}` });
		await AbuseRepository.settleProviderRun({ runId: run.id, executionStatus: "completed", routeStatus: "submitted", confirmationId: "GW2026120620097055", submittedTargets: ["trylevo.app"] });

		const { filed, providerFor } = recordingForms();
		// No inbound token email yet -> no_channel even with a screenshot.
		expect(await sendRouteNotice(gname, { body: "Evidence.", attachments: [PNG], correlationKey: "test:gname-no-token" }, { providerFor })).toEqual({ status: "no_channel" });

		const tokenUrl = "https://www.gname.com/abuse/token/NjE4YTJWY2hPbWxscEI4YXU1ZjNqNmdWWmdyK25odUJNdkJ6SWs4ZUovNDM4Y1ZNVlRJSzJyaDBwZVhiVDUwZ3EwNysyaHR2S1E=";
		await AbuseRepository.persistInboundMailWithArtifacts({
			reportId: site.reportId,
			routeId: gname.id,
			kind: "notification",
			fromAddress: "gname@gname.net",
			toAddresses: ["chrome_hedger.4f@icloud.com"],
			subject: "GNAME: Abuse Complaint Processing Notice",
			textBody: `Your abuse report case (No.GW2026120620097055) needs evidence: ${tokenUrl}`,
			messageId: "<gname-token@alibaba.com>",
			mailbox: "INBOX",
			uidValidity: 1,
			uid: 9001,
			rawMime: { name: "gname.eml", buffer: Buffer.from(`Subject: GNAME\r\n\r\n${tokenUrl}`) },
			attachments: [],
		});

		// Still requires an attachment.
		expect(await sendRouteNotice(gname, { body: "Evidence.", attachments: [], correlationKey: "test:gname-text-only" }, { providerFor })).toEqual({ status: "no_channel" });
		// With token email + screenshot -> sent with inboundMessages forwarded.
		expect(await sendRouteNotice(gname, { body: "Evidence.", attachments: [PNG], correlationKey: "test:gname-ready" }, { providerFor })).toMatchObject({ status: "sent", to: "GNAME's supplement form" });
		expect(filed).toHaveLength(1);
		expect(filed[0]!.answer.inboundMessages).toEqual([`Your abuse report case (No.GW2026120620097055) needs evidence: ${tokenUrl}`]);
		// Outbound form attachments are persisted as route artifacts and linked on the outbound message.
		const mail = (await AbuseRepository.listMailForReport(site.reportId)).find((item) => item.routeId === gname.id && item.direction === "outbound" && item.kind === "provider_form");
		expect(mail?.attachmentArtifactIds).toHaveLength(1);
		const storedArtifacts = await AbuseRepository.listRouteArtifacts(gname.id, ["outbound_provider_attachment"]);
		expect(storedArtifacts.map((item) => ({ id: item.id.toString(), name: item.name, mimeType: item.mimeType }))).toEqual([
			{ id: mail!.attachmentArtifactIds[0]!, name: "recheck.png", mimeType: "image/png" },
		]);
	});

	test("a form channel that passes rendered attachments to markSending persists those exact uploaded files", async () => {
		const { payloadHost } = await seed();
		const eranet = await routeOf(payloadHost.reportId, "eranet");
		const provider = getProviderSubmissionProvider("eranet")!;
		const channel = provider.noticeChannel as Extract<NonNullable<typeof provider.noticeChannel>, { kind: "form" }>;
		const pdf = { filename: "supplement-statement.pdf", mimeType: "application/pdf", content: Buffer.from("%PDF-1.4\n%%EOF\n") };
		const providerFor = ((key: string) => key === "eranet"
			? { ...provider, noticeChannel: { ...channel, submit: async (_answer, markSending) => { await markSending([PNG, pdf]); } } }
			: getProviderSubmissionProvider(key)) as typeof getProviderSubmissionProvider;
		expect(await sendRouteNotice(eranet, { body: "Evidence.", attachments: [PNG], correlationKey: "test:custom-form-files" }, { providerFor })).toMatchObject({ status: "sent" });
		const mail = (await AbuseRepository.listMailForReport(payloadHost.reportId)).find((item) => item.correlationKey === "test:custom-form-files");
		expect(mail?.attachmentArtifactIds).toHaveLength(2);
		const storedArtifacts = await AbuseRepository.listRouteArtifacts(eranet.id, ["outbound_provider_attachment"]);
		expect(storedArtifacts.map((item) => [item.name, item.mimeType])).toEqual([
			["recheck.png", "image/png"],
			["supplement-statement.pdf", "application/pdf"],
		]);
	});

	test("a route whose report a spam filter refused takes its follow-up unlinked too", async () => {
		// abuse@as210558.net (Proton) refused the report of direktlieferung.click as spam; a follow-up naming it as a link would be refused again.
		const { site } = await seed();
		const host = await routeOf(site.reportId, "origin-host-email");
		const run = (await AbuseRepository.getProviderRunByCorrelationKey(`email-run:${host.id}`))!;
		await (await getDb()).update(abuseProviderRuns).set({ providerPayload: { ...asRecord(run.providerPayload), hostsUnlinked: true } }).where(eq(abuseProviderRuns.id, run.id));
		const { send, sent } = recordingSend();
		const json = { filename: "payload.json", mimeType: "application/json", content: Buffer.from("{}") };
		await sendRouteNotice(host, { body: "Hello,\n\nhttps://trylevo.app/ still serves the kit; see https://phishing.support/submissions/1.", attachments: [PNG, json], correlationKey: "test:unlinked" }, { send });
		expect(sent[0]!.body).toBe("Hello,\n\ntrylevo . app/ still serves the kit; see https://phishing.support/submissions/1.");
		expect(sent[0]!.subject).not.toContain("trylevo.app");
		// The files that carry the hosts as links stay out.
		expect(sent[0]!.attachments!.map((file) => file.filename)).toEqual(["recheck.png"]);
		// A route whose report went out with its links keeps them.
		const cloudflare = await routeOf(site.reportId, "cloudflare");
		await sendRouteNotice(cloudflare, { body: "https://trylevo.app/ still serves the kit.", attachments: [], correlationKey: "test:linked" }, { send });
		expect(sent[1]!.body).toBe("https://trylevo.app/ still serves the kit.");
	});

	test("a route whose rejected reply flagged our report as suspicious takes its follow-up unlinked too, while a benign rejection keeps links", async () => {
		const { site } = await seed();
		const host = await routeOf(site.reportId, "origin-host-email");
		const reply = await AbuseRepository.persistInboundMailWithArtifacts({
			reportId: site.reportId,
			routeId: host.id,
			kind: "reply",
			fromAddress: "abuse-ams@v-sys.org",
			toAddresses: ["support@phishing.support"],
			subject: "[Abuse@15900224] Abuse report for trylevo.app",
			textBody: "Dear Customer, We have received your email message, but your meessage was evaluated as suspicious and closed.",
			messageId: "<suspicious-refusal@v-sys.org>",
			mailbox: "INBOX",
			uidValidity: 1,
			uid: 9201,
			rawMime: { name: "reply.eml", buffer: Buffer.from("Subject: Re\r\n\r\nsuspicious") },
			attachments: [],
		});
		await AbuseRepository.setMailClassification(reply.id, "rejected", "Evaluated as suspicious and closed.");
		const { send, sent } = recordingSend();
		const json = { filename: "payload.json", mimeType: "application/json", content: Buffer.from("{}") };
		await sendRouteNotice(host, { body: "Hello,\n\nhttps://trylevo.app/ still serves malware; see https://phishing.support/submissions/1.", attachments: [PNG, json], correlationKey: "test:suspicious-unlinked" }, { send });
		expect(sent[0]!.body).toBe("Hello,\n\ntrylevo . app/ still serves malware; see https://phishing.support/submissions/1.");
		expect(sent[0]!.subject).not.toContain("trylevo.app");
		expect(sent[0]!.attachments!.map((file) => file.filename)).toEqual(["recheck.png"]);
	});

	test("a route that does not exist is refused", async () => {
		await expect(sendOperatorFollowUp({ routeId: 1n, summary: "", body: "x" })).rejects.toThrow("does not exist");
	});
});
