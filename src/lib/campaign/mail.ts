import { draftMailRoute } from "../abuse/approval/drafted_mail";
import { AbuseRepository } from "../abuse/repository";
import type { AbuseProviderRoute } from "../abuse/schema";
import { hashStableJson } from "../util/hash";

/**
 * The campaign report: one abuse report per campaign whose one target is the
 * campaign, and whose routes are every mail about the campaign as a whole
 * (criminal referrals, preservation notices, brand reports). Replies
 * correlate to it by its case tag like any report's.
 */
export async function ensureCampaignReport(campaignId: bigint): Promise<{ reportId: bigint; targetId: bigint }> {
	const reportId = (await AbuseRepository.getCampaignReport(campaignId))?.id ?? await createCampaignReport(campaignId);
	const [target] = await AbuseRepository.listTargets(reportId);
	if (!target) throw new Error(`The report of campaign ${campaignId.toString()} has no target.`);
	return { reportId, targetId: target.id };
}

async function createCampaignReport(campaignId: bigint): Promise<bigint> {
	const subject = `campaign:${campaignId.toString()}`;
	try {
		return (await AbuseRepository.createReport({
			campaignId,
			reporter: {},
			request: {
				originalRequest: { kind: "campaign_mail", campaignId: campaignId.toString() },
				targets: [{ ordinal: 0, originalInput: subject, originalInputs: [subject], normalizedTarget: subject, targetType: "campaign", observedUrls: [] }],
				allegationCategory: "phishing",
				description: `Mails about phishing campaign ${campaignId.toString()} as a whole.`,
				observedUrls: [],
				evidence: [],
				requestPayloadHash: hashStableJson({ kind: "campaign_mail", campaignId: campaignId.toString() }),
			},
		})).reportId;
	} catch (error) {
		// A concurrent first mail created it; the unique campaign index kept it to one.
		const created = await AbuseRepository.getCampaignReport(campaignId);
		if (created) return created.id;
		throw error;
	}
}

/** The next free route key under `prefix` on a campaign report: `brand:dhl:3`. */
export function nextRouteKey(routes: readonly AbuseProviderRoute[], prefix: string): string {
	return `${prefix}:${routes.filter((route) => route.routeKey.startsWith(`${prefix}:`)).length + 1}`;
}

/**
 * Store one mail about a campaign as a route of its report that waits for
 * approval, with its attachments. Every mail is its own route, so each is
 * sent and answered on its own.
 */
export async function draftCampaignMail(params: {
	reportId: bigint;
	targetId: bigint;
	routeKey: string;
	registryKey: string;
	recipient: string;
	recipientLabel: string;
	draft: { subject: string; body: string };
	/** The campaign members the mail reports, by `memberKey`. */
	memberKeys: string[];
	provenance: Record<string, unknown>;
	/** What kind of mail it is, in the route snapshot (`referralMailKind`, `brandMailKind`). */
	snapshot: Record<string, unknown>;
	attachments: Array<{ name: string; mimeType: string; content: Buffer }>;
}): Promise<AbuseProviderRoute> {
	const route = await draftMailRoute({
		targetId: params.targetId,
		routeKey: params.routeKey,
		registryKey: params.registryKey,
		recipient: params.recipient,
		recipientLabel: params.recipientLabel,
		draft: params.draft,
		provenance: params.provenance,
		snapshot: { ...params.snapshot, memberKeys: params.memberKeys },
	});
	for (const attachment of params.attachments) {
		await AbuseRepository.saveRouteArtifactOnce({
			reportId: params.reportId,
			routeId: route.id,
			targetId: params.targetId,
			name: attachment.name,
			kind: "referral_attachment",
			mimeType: attachment.mimeType,
			buffer: attachment.content,
		});
	}
	return route;
}
