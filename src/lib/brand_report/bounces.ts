import { AbuseRepository } from "../abuse/repository";
import type { AbuseProviderRoute } from "../abuse/schema";
import { getBrandOwner, setBrandOwnerEnabled } from "./directory";
import { resendingRoutes } from "../referral/routes";
import { brandIdOf, brandRegistryKey } from "./routes";

/** This many brand mails in a row that never arrived switch the brand's entry off. */
export const BOUNCES_TO_DISABLE = 2;

/** Outcomes of a brand mail that say it reached the brand's mail server. */
const DELIVERED = new Set(["submitted", "awaiting_provider_reply", "acknowledged", "provider_rejected"]);

/**
 * When the brand's last mails all failed for good, its mailbox is dead or
 * refuses us: the entry is switched off (logged as a change) and nothing
 * more is sent until the operator or discovery fixes it. Only settled mails
 * count, in the order they settled: one still queued or sending, or bounced
 * with its resend queued (a temporary failure, our relay's refusal), says
 * nothing yet. A final SMTP refusal (`failed`) counts like a bounce. Called
 * after every permanent bounce and before every brand mail is composed.
 * Returns whether it was switched off.
 */
export async function disableBrandAfterBounces(route: Pick<AbuseProviderRoute, "providerRegistryKey">): Promise<boolean> {
	const brandId = brandIdOf(route);
	if (!brandId) return false;
	const owner = await getBrandOwner(brandId);
	if (!owner?.enabled || owner.channel.kind !== "email") return false;
	const address = owner.channel.address;
	// Mails to an address the entry no longer names do not count against it.
	const mails = (await AbuseRepository.listCampaignRoutesByRegistryKey(brandRegistryKey(brandId))).filter((candidate) => candidate.verifiedEmail === address);
	const resending = await resendingRoutes(mails);
	const settled = mails
		.filter((candidate) => DELIVERED.has(candidate.status) || candidate.status === "failed" || (candidate.status === "delivery_failed" && !resending.has(candidate.id)))
		.sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime());
	const last = settled.slice(-BOUNCES_TO_DISABLE);
	if (last.length < BOUNCES_TO_DISABLE || last.some((candidate) => DELIVERED.has(candidate.status))) return false;
	await setBrandOwnerEnabled(brandId, false, "discovery", `disabled after ${BOUNCES_TO_DISABLE} bounces in a row`);
	return true;
}
