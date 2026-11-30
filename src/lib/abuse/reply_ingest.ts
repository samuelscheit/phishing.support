import type { ParsedMail } from "mailparser";

import { headerStrings, messageBody, normalizeMessageId, references } from "../imap/rfc";
import type { AbuseProviderRoute } from "./schema";
import { persistInboundAbuseMail, type InboundMailKind } from "./mail/inbound";
import { authenticatedSender, caseSubmissionIdsIn, caseTagsIn } from "./mail/correlation";
import { deliveryFailure } from "./mail/delivery_report";
import { listProviderSubmissionProviders } from "./providers";
import type { ProviderInboundMail } from "./providers/submission_contracts";
import { registrableDomain } from "./security/security";
import { AbuseRepository } from "./repository";

export type ProviderReplyMatch =
	/**
	 * The message correlates with exactly one report route. A bounce names the
	 * outbound Message-IDs it returned, which settle that delivery.
	 */
	| { kind: "reply"; route: AbuseProviderRoute; mailKind: InboundMailKind; bouncedMessageIds?: string[] }
	/** A provider notification whose content its API already supplies. */
	| { kind: "provider_api" }
	/** The message names one of our reports but cannot be tied to exactly one route. */
	| { kind: "ambiguous" }
	| { kind: "none" };

/**
 * Mail from a direct provider's authenticated notification domain belongs to
 * the route whose receipt it names, else to the provider's one submitted
 * route for the reported target it names; one that names neither falls
 * through to the regular reply matching. A provider without either matcher
 * reads its correspondence from its API, so its mail is not attached again.
 */
async function matchProviderNotification(sender: string, text: string): Promise<ProviderReplyMatch | undefined> {
	const domain = registrableDomain(sender.slice(sender.lastIndexOf("@") + 1));
	const providers = listProviderSubmissionProviders().filter((provider) => provider.inboundMail?.senderDomains.includes(domain ?? ""));
	if (providers.length === 0) return undefined;
	const matchers = providers.filter((provider) => provider.inboundMail?.confirmationIds || provider.inboundMail?.targetsNamed);
	if (matchers.length === 0) return { kind: "provider_api" };
	const named = (read: (mail: ProviderInboundMail) => ((text: string) => string[]) | undefined) => {
		const readers = matchers.filter((provider) => read(provider.inboundMail!));
		return {
			providerRegistryKeys: readers.map((provider) => provider.definition.key),
			values: [...new Set(readers.flatMap((provider) => read(provider.inboundMail!)!(text)))],
		};
	};
	const receipts = named((mail) => mail.confirmationIds);
	const byReceipt = await AbuseRepository.findRouteByConfirmationId({ providerRegistryKeys: receipts.providerRegistryKeys, confirmationIds: receipts.values });
	const targets = named((mail) => mail.targetsNamed);
	const { route, matched } = byReceipt
		? { route: byReceipt, matched: true }
		: await AbuseRepository.findSubmittedRouteByTarget({ providerRegistryKeys: targets.providerRegistryKeys, targets: targets.values });
	if (matched && !route) return { kind: "ambiguous" };
	// A mail naming no receipt or target of ours (a reply to a report mailed
	// before the provider had a form) is matched like any other reply.
	if (!route) return undefined;
	const messageKind = matchers.find((provider) => provider.definition.key === route.providerRegistryKey)?.inboundMail?.messageKind;
	return { kind: "reply", route, mailKind: messageKind ?? "notification" };
}

/**
 * The receiving mail server whose Authentication-Results are trusted to vouch
 * for a sender (iCloud for the service mailbox).
 */
const TRUSTED_AUTHSERV_ID = "icloud.com";

/**
 * Correlate inbound mail with a sent report, strongest evidence first:
 * 1. our generated Reply-To identity or one of our Message-IDs in
 *    In-Reply-To/References (a bounce names ours in its returned headers),
 *    a delivery report being a bounce even when it is threaded like a reply
 *    (Exchange threads its non-delivery reports to the returned mail);
 * 2. an authenticated sender we emailed, plus our case tag or case URL;
 * 3. an authenticated sender we emailed, plus our exact original subject.
 * A message that names several routes attaches to none.
 */
export async function matchProviderReply(parsed: ParsedMail, recipientAddresses: string[]): Promise<ProviderReplyMatch> {
	const inReplyTo = normalizeMessageId(parsed.inReplyTo ?? headerStrings(parsed, "in-reply-to")[0]);
	const messageReferences = references(parsed);
	const correlation = await AbuseRepository.findCorrelatedInboundRoute({ recipients: recipientAddresses, inReplyTo, references: messageReferences });
	if (correlation.matched && !correlation.route) return { kind: "ambiguous" };

	const bounce = deliveryFailure(parsed);
	if (bounce) {
		const bouncedMessageIds = [...new Set([...bounce.messageIds, ...[inReplyTo, ...messageReferences].filter((id): id is string => Boolean(id)).map((id) => id.toLowerCase())])];
		const route = correlation.route ?? await AbuseRepository.findBouncedOutboundRoute(bounce.messageIds);
		return route ? { kind: "reply", route, mailKind: "bounce", bouncedMessageIds } : { kind: "none" };
	}
	if (correlation.route) return { kind: "reply", route: correlation.route, mailKind: "reply" };

	const sender = authenticatedSender(parsed, TRUSTED_AUTHSERV_ID);
	const body = messageBody(parsed);
	const notification = sender ? await matchProviderNotification(sender, `${parsed.subject ?? ""}\n${body}`) : undefined;
	if (notification) return notification;
	if (sender) {
		const searchable = `${parsed.subject ?? ""}\n${body}`;
		const bySender = await AbuseRepository.findReplyRouteForSender({
			sender,
			caseTags: caseTagsIn(searchable),
			submissionIds: caseSubmissionIdsIn(searchable),
			subject: parsed.subject ?? "",
		});
		if (bySender.route) return { kind: "reply", route: bySender.route, mailKind: "reply" };
		if (bySender.matched) return { kind: "ambiguous" };
	}
	return { kind: "none" };
}

/**
 * Persist one provider reply with its raw MIME and attachments and queue its
 * classifier once per message. Replays of the same UID or RFC Message-ID
 * resolve to the stored row.
 */
export async function storeProviderReply(params: {
	route: AbuseProviderRoute;
	mailKind: InboundMailKind;
	bouncedMessageIds?: string[];
	parsed: ParsedMail;
	raw: Buffer;
	recipientAddresses: string[];
	mailbox: string;
	uidValidity: number;
	uid: number;
}): Promise<{ messageId: bigint; reason: "stored_provider_reply" | "duplicate_message_id" | "duplicate_imap_delivery" }> {
	const messageId = normalizeMessageId(params.parsed.messageId ?? headerStrings(params.parsed, "message-id")[0]);
	const existing = messageId ? await AbuseRepository.getInboundMailByMessageId(messageId) : undefined;
	if (existing) {
		// A prior attempt may have stored the message while its classifier job
		// was not queued yet.
		await AbuseRepository.ensureInboundReplyClassification(existing.id);
		return { messageId: existing.id, reason: "duplicate_message_id" };
	}
	const stored = await persistInboundAbuseMail({
		kind: params.mailKind,
		...(params.bouncedMessageIds ? { bouncedMessageIds: params.bouncedMessageIds } : {}),
		routeId: params.route.id,
		reportId: params.route.reportId,
		recipientAddresses: params.recipientAddresses,
		rawMime: params.raw,
		mailbox: params.mailbox,
		uidValidity: params.uidValidity,
		uid: params.uid,
	});
	return { messageId: stored.messageId, reason: stored.created ? "stored_provider_reply" : "duplicate_imap_delivery" };
}
