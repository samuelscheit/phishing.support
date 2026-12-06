import { AbuseRepository } from "../abuse/repository";
import type { AbuseProviderRoute } from "../abuse/schema";
import { getBrandOwner, setBrandOwnerEnabled } from "./directory";
import { brandIdOf, brandRegistryKey } from "./routes";

/** This many brand mails in a row that never arrived switch the brand's entry off. */
export const BOUNCES_TO_DISABLE = 2;

/**
 * After a brand mail bounced for good: when the brand's last mails all
 * bounced, its mailbox is dead or refuses us, so the entry is switched off
 * (logged as a change) and nothing more is sent until the operator or
 * discovery fixes it. Returns whether it was switched off.
 */
export async function disableBrandAfterBounces(route: Pick<AbuseProviderRoute, "providerRegistryKey">): Promise<boolean> {
	const brandId = brandIdOf(route);
	if (!brandId) return false;
	const owner = await getBrandOwner(brandId);
	if (!owner?.enabled) return false;
	const sent = (await AbuseRepository.listCampaignRoutesByRegistryKey(brandRegistryKey(brandId)))
		.filter((candidate) => candidate.status !== "awaiting_approval" && candidate.status !== "discarded")
		.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
	// Mails to an address the entry no longer names do not count against it.
	const channel = owner.channel;
	const current = channel.kind === "email" ? sent.filter((candidate) => candidate.verifiedEmail === channel.address) : [];
	const last = current.slice(-BOUNCES_TO_DISABLE);
	if (last.length < BOUNCES_TO_DISABLE || !last.every((candidate) => candidate.status === "delivery_failed")) return false;
	await setBrandOwnerEnabled(brandId, false, "discovery", `disabled after ${BOUNCES_TO_DISABLE} bounces in a row`);
	return true;
}
