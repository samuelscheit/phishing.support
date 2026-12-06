import { and, eq } from "drizzle-orm";

import { getDb } from "../db";
import { SubmissionsEntity } from "../db/entities/submissions";
import { validateAbuseReportRequest } from "../abuse/contracts";
import { abuseCaseTag } from "../abuse/mail/correlation";
import { sendAbuseEmailRoute } from "../abuse/mail/send";
import { AbuseRepository } from "../abuse/repository";
import { jobs } from "../abuse/schema";
import { sendEmail } from "../abuse/worker/email";
import type { ExtractedIndicator } from "./indicators";
import type { CampaignMember } from "./members";
import { CampaignRepository } from "./repository";

/** Test fixtures for campaign mails: confirmed sites with their takedown reports, and delivery through the real worker. */

/** The secret half of a bot token, as long as real ones are. */
export const TOKEN_SECRET = "AAEsecretSecretSecretSecretSecret0123";

export const telegram = (botId: string): ExtractedIndicator => ({
	kind: "operator_server",
	value: `telegram-bot:${botId}`,
	links: true,
	evidence: { roles: ["receives_data"], backendKind: "telegram_bot", endpointUrl: `https://api.telegram.org/bot${botId}:${TOKEN_SECRET}/sendMessage`, method: "POST", observedAt: "2026-11-10T08:00:00.000Z", matchedFields: ["email", "password"], telegram: { token: `${botId}:${TOKEN_SECRET}`, botId, username: "dhl_paket_bot", chatId: "-100200300" } },
});

export const kit = (sha: string): ExtractedIndicator => ({ kind: "kit_fingerprint", value: sha, links: true, evidence: { fileKind: "script", url: "https://kit.example/app.js", size: 18_000 } });

export function campaignFixtures() {
	/** The member each reported case is for its one site. */
	const members = new Map<bigint, CampaignMember>();
	const memberOf = (id: bigint) => members.get(id)!;

	/** A confirmed site with its takedown report, mailed to `abuseMailbox` when given. */
	async function reportedSite(id: bigint, host: string, abuseMailbox?: string) {
		await SubmissionsEntity.create({
			id,
			kind: "website",
			data: { kind: "website", website: { url: `https://${host}/login`, whois: { ip_rdaps: [], rdap: { domain: host, status: [], nameservers: [], events: { registration: "2026-11-01T00:00:00Z" }, registrar: { remarks: "", roles: ["registrar"], links: [], publicIds: [], vcard: { fn: "Example Registrar Ltd" }, abuse: null } } } } },
			dedupeKey: `website-${host}`,
			status: "reported",
		});
		const request = await validateAbuseReportRequest({
			targets: [host],
			allegationCategory: "phishing",
			description: "A credential-harvesting page impersonates DHL.",
			observedUrls: [{ target: host, urls: [`https://${host}/login`] }],
			legalBrandUrl: "https://www.dhl.de/",
		});
		const report = await AbuseRepository.createReport({ request, reporter: {}, submissionId: id });
		members.set(id, { submissionId: id, reportId: report.reportId });
		if (!abuseMailbox) return;
		const [target] = await AbuseRepository.listTargets(report.reportId);
		const route = await AbuseRepository.upsertResolvedRoute(target!.id, {
			routeKey: `email:${abuseMailbox}`,
			providerRegistryKey: `email:${abuseMailbox.split("@")[1]}`,
			providerDisplayName: "Hostinger International Ltd.",
			routeType: "email",
			verifiedEmail: abuseMailbox,
			resolverProvenance: { source: "test" },
			resolutionSnapshot: {},
			status: "verified",
		});
		const delivery = await AbuseRepository.beginEmailDelivery({ routeId: route.id, providerPayload: { source: "test" }, correlationKey: `test-mail:${route.id.toString()}` });
		await sendAbuseEmailRoute({
			reportId: report.reportId,
			routeId: route.id,
			runId: delivery!.run.id,
			recipient: abuseMailbox,
			subject: `[Phishing Support] [${abuseCaseTag(report.reportId)}] Abuse report for ${host}`,
			body: "Takedown report.",
			correlationKey: delivery!.run.correlationKey,
			transport: { sendMail: async () => ({ messageId: "smtp-test" }) },
		});
		await AbuseRepository.settleEmailDelivery({ runId: delivery!.run.id, expectedRunStatus: "starting", expectedRouteStatus: "running", outcome: "sent" });
	}

	async function campaignOf(submissionId: bigint): Promise<bigint> {
		const campaignId = await CampaignRepository.campaignForMember(memberOf(submissionId));
		if (campaignId === undefined) throw new Error("The site has no campaign.");
		return campaignId;
	}

	return { members, memberOf, reportedSite, campaignOf };
}

export async function sendJobs(routeId: bigint) {
	const db = await getDb();
	return db.select().from(jobs).where(and(eq(jobs.routeId, routeId), eq(jobs.jobType, "send_email"))).all();
}

/** Run the approved mail through the real worker and MIME boundary; return what went over SMTP. */
export async function deliver(routeId: bigint): Promise<string> {
	let raw = "";
	await sendEmail(routeId, {
		markUnknownExternal: async (params) => { throw new Error(params.error); },
		send: (params) => sendAbuseEmailRoute({ ...params, transport: { sendMail: async (message) => { raw = message.raw.toString("utf8"); return { messageId: `smtp-${routeId.toString()}` }; } } }),
	});
	// The worker completes the job it ran; a queued send job would read as a resend still on its way (`resendingRoutes`).
	const db = await getDb();
	db.update(jobs).set({ status: "completed" }).where(and(eq(jobs.routeId, routeId), eq(jobs.jobType, "send_email"), eq(jobs.status, "queued"))).run();
	return raw;
}
