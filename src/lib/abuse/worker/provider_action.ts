import { checkSoonAfter } from "../../liveness/schedule";
import { providerVerdict } from "../providers/message_decision";
import type { AbuseMailMessage, AbuseProviderRoute } from "../schema";

/**
 * A provider that acted on the reported site (a CDN's block, a host's
 * suspension) has its target checked within the hour, so an operator who
 * answers by moving the site is caught the same day.
 */
export async function recheckAfterProviderAction(
	route: Pick<AbuseProviderRoute, "providerRegistryKey" | "targetId">,
	messages: ReadonlyArray<Pick<AbuseMailMessage, "direction" | "correlationKey" | "subject" | "textBody" | "occurredAt"> & Partial<Pick<AbuseMailMessage, "classification">>>,
): Promise<void> {
	const acted = messages.findLast((message) => message.direction === "inbound"
		&& (message.classification ?? providerVerdict(route, message)) === "action_taken");
	if (acted) await checkSoonAfter(route.targetId, acted.occurredAt);
}
