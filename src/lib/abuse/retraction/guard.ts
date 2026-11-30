import { siteGroupOf } from "../../network/registered_domain";
import { getRetractedSiteGroup } from "../persistence/retraction";
import type { RetractedSiteGroup } from "../schema";

/**
 * The block on `url`'s site group, when an operator found it legitimate on
 * retracting a case that reported it: `createReport` refuses any report of
 * it until the block is lifted (`liftRetractedSiteGroup`).
 */
export async function retractedSiteGroup(url: string): Promise<RetractedSiteGroup | undefined> {
	let siteGroup: string;
	try {
		siteGroup = siteGroupOf(url).key;
	} catch {
		return undefined;
	}
	return getRetractedSiteGroup(siteGroup);
}
