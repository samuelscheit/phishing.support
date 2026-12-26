import { classifyProviderReply, extractVerifiedProviderLinks } from "../mail/reply";
import { isRelayRefusal } from "../mail/relay_refusal";
import { isAttachmentRefusal, isImageAttachment, isMessageSizeRejection } from "../mail/attachment_policy";
import { isContentRefusal } from "../mail/content_refusal";
import { getProviderSubmissionProvider, getProviderSubmissionProviderForMailbox, listProviderSubmissionProviders } from "../providers";
import { DAY_MS } from "../../util/date_time";
import { verifiedDomainsForEmailRoute } from "../providers/email";
import { AbuseRepository } from "../repository";
import { remainingContacts, routeContact, withRouteContact, type fallbackContactsOf } from "../resolver/contact_chain";
import { contactRoute } from "../resolver/routes";
import { deliveryRetryDelayMs } from "./retry";
import { queueRouteDelivery } from "./schedule";
import { recheckAfterProviderAction } from "./provider_action";
import { asRecord, type JsonRecord } from "../../util/values";
import { abuseCaseTag, decisionFollowUpKey } from "../mail/correlation";
import { deliveryReport } from "../mail/delivery_report";
import { caseReferenceCandidates } from "../../referral/case_reference";
import { queueRelayResend, queueSizeResendIfEligible, sizeResendDedupeKey } from "./email";
import { isAuthorityRoute } from "../../referral/routes";
import { disableBrandAfterBounces } from "../../brand_report/bounces";
import { draftBgpContactRoute } from "../approval/drafted_mail";
import { approvalDraftOf } from "../persistence/approvals";
import { reconcileUncertainEmailFromReply, settleCorrelatedFollowUpBounce } from "../persistence/email_delivery";
import type { AbuseMailClassification, AbuseMailMessage, AbuseProviderRoute } from "../schema";
import { providerVerdict } from "../providers/message_decision";
import { acceptsReport } from "../mail/types";

async function enqueueDecisionFollowUp(route: AbuseProviderRoute, message: AbuseMailMessage, state: AbuseMailClassification, detail?: string): Promise<void> {
	if (!message.textBody?.trim()) return;
	await AbuseRepository.enqueueJobOnce({
		jobType: "follow_up_provider_decision",
		reportId: route.reportId,
		routeId: route.id,
		payload: {
			state,
			...(detail ? { detail } : {}),
			messageId: message.id.toString(),
		},
		dedupeKey: decisionFollowUpKey(route.id, state),
	});
}

function providerContestsClassification(route: AbuseProviderRoute, classification: AbuseMailClassification): boolean {
	if (route.routeType !== "provider_submission") return false;
	return Boolean(getProviderSubmissionProvider(route.providerRegistryKey)?.decisionFollowUp?.contestedStates.includes(classification));
}

const DECISION_FOLLOW_UP_BACKFILL_WINDOW_MS = 14 * DAY_MS;

/**
 * At worker start: queue decision follow-ups for recent contested provider
 * notifications that were classified before a provider's follow-up channel
 * existed or before a deploy finished. `enqueueJobOnce` deduplicates by
 * route and state so already-queued, completed, or failed follow-ups are
 * never queued a second time.
 */
export async function ensureDecisionFollowUps(now = new Date()): Promise<void> {
	const providers = listProviderSubmissionProviders().filter((provider) => provider.decisionFollowUp && provider.noticeChannel);
	const keys = providers.map((provider) => provider.definition.key);
	const classifications = [...new Set(providers.flatMap((provider) => provider.decisionFollowUp!.contestedStates))]
		.filter((state): state is AbuseMailClassification => ["action_taken", "acknowledged", "rejected", "not_monitored", "needs_more_information", "ambiguous", "bounce", "relay_refused"].includes(state));
	if (!keys.length || !classifications.length) return;
	const since = new Date(now.getTime() - DECISION_FOLLOW_UP_BACKFILL_WINDOW_MS);
	for (const { route, message } of await AbuseRepository.listContestedNotificationsSince({ providerRegistryKeys: keys, classifications, since })) {
		if (!message.classification || !providerContestsClassification(route, message.classification)) continue;
		await enqueueDecisionFollowUp(route, message, message.classification, message.disposition ?? undefined);
	}
}

/** A provider's own rules and the fallback classifier both produce the same recorded decision. */
async function recordProviderReply(route: AbuseProviderRoute, message: AbuseMailMessage, classification: AbuseMailClassification, rationale: string) {
	await AbuseRepository.setMailClassification(message.id, classification, rationale);
	await recheckAfterProviderAction(route, [{ ...message, classification }]);
}

export async function classifyReply(messageId: bigint): Promise<void> {
	const message = await AbuseRepository.getMailMessage(messageId);
	if (!message) return;
	const route = await AbuseRepository.getRoute(message.routeId);
	if (!route) return;
	if (message.kind === "notification") {
		// A provider status update about a report it received is part of the
		// case record; it never changes the route by itself. Its classification
		// is the decision the provider's own rules read in it, a receipt they
		// know included; wording they do not know is read like any reply, so a
		// refusal never passes for a receipt.
		const verdict = providerVerdict(route, message);
		let classification: AbuseMailClassification;
		let detail: string | undefined;
		if (verdict) {
			classification = verdict;
			await recordProviderReply(route, message, verdict, "provider_notification");
		} else {
			const result = await classifyProviderReply({ text: message.textBody ?? "", from: message.fromAddress ?? undefined });
			classification = result.classification;
			detail = result.rationale || undefined;
			await recordProviderReply(route, message, result.classification, result.rationale);
		}
		if (providerContestsClassification(route, classification)) {
			await enqueueDecisionFollowUp(route, message, classification, detail);
		}
		return;
	}
	if (message.kind === "bounce") {
		await settleDeliveryFailure(message, route);
		return;
	}
	// A mail the operator approved (a referral, a preservation notice, an escalation to an oversight body) is answered to the operator.
	if (approvalDraftOf(route)) {
		await classifyApprovedMailReply(message, route);
		return;
	}
	const result = await classifyProviderReply({ text: message.textBody ?? "", from: message.fromAddress ?? undefined });
	// A mailbox a reviewed provider owns already has its code-owned form route; its
	// "use our form" answer must not start a second filing by the generic browser agent.
	const providerOwnsMailbox = !!route.verifiedEmail && !!getProviderSubmissionProviderForMailbox(route.verifiedEmail);
	const links = result.classification === "not_monitored" && !providerOwnsMailbox
		? await extractVerifiedProviderLinks({
			verifiedDomains: route.verifiedEmail ? verifiedDomainsForEmailRoute(route.verifiedEmail) : undefined,
			text: message.textBody ?? "",
		})
		: [];
	await recordProviderReply(route, message, result.classification, result.rationale);
	const advanceEmailRoute = async (to: "acknowledged" | "provider_rejected", data?: Record<string, unknown>): Promise<boolean> => {
		if (route.status === "unknown_external_state") {
			const reconciled = await reconcileUncertainEmailFromReply({
				inboundMessageId: message.id,
				nextRouteStatus: to,
				reason: "exact_reply_reconciled",
			});
			return reconciled.reconciled;
		}
		return AbuseRepository.transitionRouteStatus({ routeId: route.id, from: "awaiting_provider_reply", to, ...(data ? { data } : {}) });
	};
	if (acceptsReport(result.classification)) {
		await advanceEmailRoute("acknowledged");
	} else if (result.classification === "not_monitored" && links.length > 0) {
		// A link only reaches this point after exact provider-origin and every
		// redirect hop was revalidated. The generic task still gets only a
		// code-owned prompt and immutable stored payload.
		if (await AbuseRepository.transitionRouteStatus({
			routeId: route.id,
			from: "awaiting_provider_reply",
			to: "escalating_to_portal",
			data: { providerLink: links[0] },
		})) {
			await AbuseRepository.enqueueJob({
				jobType: "run_portal",
				reportId: route.reportId,
				routeId: route.id,
				payload: { providerLink: links[0], sourceMailMessageId: message.id.toString() },
				dedupeKey: `generic-portal:${route.id.toString()}`,
			});
		}
	} else if (result.classification === "not_monitored" && providerOwnsMailbox) {
		// The reply is the provider's standard answer to mail; the report stays with it.
	} else if (result.classification === "not_monitored") {
		await advanceEmailRoute("provider_rejected", { reason: "provider_mailbox_not_monitored_without_verified_form" });
	} else if (result.classification === "needs_more_information") {
		const progressed = await advanceEmailRoute("acknowledged");
		if ((progressed || route.status !== "unknown_external_state") && ((route.routeType === "email" && route.verifiedEmail) || providerContestsClassification(route, result.classification))) {
			await enqueueDecisionFollowUp(route, message, result.classification, result.rationale);
		}
	} else if (result.classification === "rejected") {
		const progressed = await advanceEmailRoute("provider_rejected");
		if ((progressed || route.status !== "unknown_external_state") && ((route.routeType === "email" && route.verifiedEmail) || providerContestsClassification(route, result.classification))) {
			await enqueueDecisionFollowUp(route, message, result.classification, result.rationale);
		}
	}
}

/**
 * Permanent refusals of what the report carries, not of the mailbox: the
 * report goes once more in a form the server may take (worker/email.ts
 * `readSendEmailPayload`). A second refusal of the same kind is the mailbox's.
 */
type Refusal = { text: string; diagnostic: string | undefined; approved: boolean };

const CONTENT_REFUSALS = [
	// An attached file (the phishing mail, xarf.json): they go as text.
	{ disposition: "attachment_refusal", retryReason: "attachment_refused", dedupePrefix: "attachment-resend", refused: ({ text }: Refusal) => isAttachmentRefusal(text) },
	// A spam filter (mail/content_refusal.ts): the reported hosts go unlinked; a mail the operator approved goes only as approved.
	{ disposition: "content_refusal", retryReason: "content_refused", dedupePrefix: "content-resend", refused: ({ diagnostic, approved }: Refusal) => !approved && diagnostic !== undefined && isContentRefusal(diagnostic) },
] as const;

/**
 * A delivery report for the route's mail, which ingestion recognised by its
 * structure (mail/delivery_report.ts), never by the reply classifier: an
 * autoresponder reads like a bounce to a model but proves the mailbox works.
 */
async function settleDeliveryFailure(message: AbuseMailMessage, route: AbuseProviderRoute): Promise<void> {
	const text = message.textBody ?? "";
	const { outcome, diagnostic } = deliveryReport(text);
	const failureReason = diagnostic ?? "The recipient's mail server rejected the report.";
	const approved = Boolean(approvalDraftOf(route));
	const relayRefused = isRelayRefusal(text);
	// A bounce matching a follow-up or operator-answer outbound message settles
	// only that follow-up independently: it must never demote the original
	// report, queue a second original complaint, or trigger fallback routing.
	const followUpBounce = await settleCorrelatedFollowUpBounce({
		inboundMessageId: message.id,
		failureReason,
		reason: relayRefused ? "relay_refused" : "provider_bounce",
	});
	if (followUpBounce.matched) {
		await AbuseRepository.setMailClassification(
			message.id,
			relayRefused ? "relay_refused" : "bounce",
			relayRefused ? "relay_refusal" : "delivery_status_notification",
		);
		return;
	}
	if (relayRefused) {
		// Our relay, not the provider, refused the report: its mailbox is not dead, so no
		// other contact is tried. The relay gets one more attempt (queueRelayResend).
		await AbuseRepository.setMailClassification(message.id, "relay_refused", "relay_refusal");
		await settleBounce(message.id, route, { retry: false, reason: "relay_refused", failureReason });
		const settled = await AbuseRepository.getRoute(route.id);
		if (settled?.status === "delivery_failed") await queueRelayResend(settled);
		return;
	}
	const isSizeBounce = outcome === "permanent"
		&& !approved
		&& (
			(diagnostic !== undefined && isMessageSizeRejection(diagnostic))
			|| /\bStatus:\s*5\.(?:3\.4|2\.3)\b/i.test(text)
			|| (diagnostic === undefined && isMessageSizeRejection(text))
		);
	if (isSizeBounce) {
		const run = (message.runId ? await AbuseRepository.getProviderRun(message.runId) : undefined)
			?? await AbuseRepository.getProviderRunByCorrelationKey(`email-run:${route.id.toString()}`);
		const omitScreenshots = asRecord(run?.providerPayload)?.omitScreenshots === true;
		const existingSizeJob = await AbuseRepository.latestJobByDedupeKey(sizeResendDedupeKey(route.id));
		const earlierSizeRefusal = Boolean(existingSizeJob)
			|| (await AbuseRepository.listMailForReport(route.reportId))
				.some((other) => other.routeId === route.id && other.id !== message.id && other.disposition === "size_refusal");
		const sentAttachments = await AbuseRepository.listRouteArtifacts(route.id, ["outbound_mail_attachment"]);
		const hasSentImages = sentAttachments.some((artifact) => isImageAttachment({ filename: artifact.name, mimeType: artifact.mimeType }));
		const isXarfOnlyRoute = Boolean(route.verifiedEmail && getProviderSubmissionProviderForMailbox(route.verifiedEmail)?.definition.emailFallback?.format === "xarf");
		const hasXarfImages = isXarfOnlyRoute
			&& ((await AbuseRepository.getReportInput(route.reportId))?.evidenceArtifacts ?? [])
				.some((artifact) => isImageAttachment({ filename: artifact.name, mimeType: artifact.mimeType }));
		const hasScreenshots = !omitScreenshots && (hasSentImages || hasXarfImages);
		if (!earlierSizeRefusal && hasScreenshots) {
			await AbuseRepository.setMailClassification(message.id, "bounce", "size_refusal");
			if (await settleBounce(message.id, route, { retry: false, failureReason }) === "settled") {
				await queueSizeResendIfEligible({
					route,
					runId: run?.id,
					error: failureReason,
					omitScreenshots,
					hasScreenshots,
				});
			}
			return;
		}
	}
	const refusal = outcome === "permanent" ? CONTENT_REFUSALS.find((kind) => kind.refused({ text, diagnostic, approved })) : undefined;
	if (refusal) {
		const dedupeKey = `${refusal.dedupePrefix}:${route.id.toString()}`;
		const earlier = (await AbuseRepository.listMailForReport(route.reportId))
			.some((other) => other.routeId === route.id && other.id !== message.id && other.disposition === refusal.disposition)
			|| Boolean(await AbuseRepository.latestJobByDedupeKey(dedupeKey));
		if (!earlier) {
			await AbuseRepository.setMailClassification(message.id, "bounce", refusal.disposition);
			if (await settleBounce(message.id, route, { retry: false, failureReason }) === "settled") {
				await AbuseRepository.enqueueJobOnce({
					jobType: "send_email",
					reportId: route.reportId,
					routeId: route.id,
					payload: { retryReason: refusal.retryReason },
					dedupeKey,
				});
			}
			return;
		}
	}
	await AbuseRepository.setMailClassification(message.id, "bounce", "delivery_status_notification");
	// A temporary failure is resent with backoff until its bound; past it, it
	// counts as permanent.
	const routeRunKeys = new Set(
		(await AbuseRepository.listProviderRunsForReport(route.reportId))
			.filter((run) => run.routeId === route.id)
			.map((run) => run.correlationKey),
	);
	routeRunKeys.add(`email-run:${route.id.toString()}`);
	const sends = (await AbuseRepository.listMailForReport(route.reportId))
		.filter((other) => other.routeId === route.id && other.direction === "outbound" && (!other.correlationKey || routeRunKeys.has(other.correlationKey)))
		.map((send) => send.createdAt);
	const retryAfterMs = outcome === "temporary" ? deliveryRetryDelayMs(sends, new Date()) : undefined;
	const settlement = retryAfterMs !== undefined
		? await settleBounce(message.id, route, { retry: true, retryAfterMs, failureReason })
		: await settleBounce(message.id, route, outcome === "temporary"
			? { retry: false, reason: "delivery_retries_exhausted", failureReason: `${failureReason} (temporary failures over ${sends.length} sends; treated as permanent)` }
			: { retry: false, failureReason });
	// The mailbox will never accept the report; move on to the target's next
	// published abuse contact.
	if (retryAfterMs === undefined && settlement !== "unchanged") {
		await routeToNextContact(route.id);
		// A brand whose mailbox keeps refusing us is switched off until it is fixed.
		await disableBrandAfterBounces(route);
	}
}

/**
 * A reply to a mail the operator approved (a criminal referral, a
 * preservation notice, an escalation to an oversight body) is read by the
 * operator, never acted on by a provider workflow: it is classified for the
 * record and closes the wait. An authority's reply that names exactly one
 * file number of its own sets the route's case reference; several are kept
 * as candidates for the operator to choose from.
 */
async function classifyApprovedMailReply(message: AbuseMailMessage, route: AbuseProviderRoute): Promise<void> {
	const text = message.textBody ?? "";
	const result = await classifyProviderReply({ text, from: message.fromAddress ?? undefined });
	await AbuseRepository.setMailClassification(message.id, result.classification, result.rationale);
	if (isAuthorityRoute(route)) {
		const candidates = caseReferenceCandidates(`${message.subject ?? ""}\n${text}`, [abuseCaseTag(route.reportId)]);
		await AbuseRepository.appendEvent({
			reportId: route.reportId,
			routeId: route.id,
			eventType: "referral.reply_received",
			data: { messageId: message.id.toString(), classification: result.classification, caseReferenceCandidates: candidates.map((candidate) => candidate.value) },
		});
		if (route.status === "unknown_external_state") {
			const nextRouteStatus = result.classification === "rejected" || result.classification === "not_monitored"
				? "provider_rejected"
				: acceptsReport(result.classification) || candidates.length > 0
					? "acknowledged"
					: undefined;
			if (!nextRouteStatus) return;
			const { reconciled } = await reconcileUncertainEmailFromReply({
				inboundMessageId: message.id,
				nextRouteStatus,
				reason: "exact_authority_reply_reconciled",
			});
			if (reconciled && nextRouteStatus === "acknowledged" && candidates.length === 1 && !route.caseReference) {
				await AbuseRepository.setCaseReference(route.id, candidates[0]!.value, `reply:${message.id.toString()}`);
			}
			return;
		}
		if (candidates.length === 1 && !route.caseReference) await AbuseRepository.setCaseReference(route.id, candidates[0]!.value, `reply:${message.id.toString()}`);
		// Any answer from the authority, a transfer to another office included, is a receipt.
		await AbuseRepository.transitionRouteStatus({ routeId: route.id, from: "awaiting_provider_reply", to: "acknowledged" });
		return;
	}
	const to = result.classification === "rejected" || result.classification === "not_monitored" ? "provider_rejected" : acceptsReport(result.classification) ? "acknowledged" : undefined;
	if (!to) return;
	if (route.status === "unknown_external_state") {
		await reconcileUncertainEmailFromReply({
			inboundMessageId: message.id,
			nextRouteStatus: to,
			reason: "exact_approved_reply_reconciled",
		});
		return;
	}
	await AbuseRepository.transitionRouteStatus({ routeId: route.id, from: "awaiting_provider_reply", to });
}

/**
 * A bounce may arrive immediately after SMTP acceptance, before the sender
 * moves the run/route into its normal waiting state. Correlate and settle all
 * three records atomically so a late sender completion cannot restore
 * `awaiting_provider_reply` over the known delivery failure.
 *
 * `settled`: the bounced send failed. `uncorrelated`: the bounce names no
 * send of the route, which it ends instead. `unchanged`: nothing changed,
 * above all for a notice about a send that already failed (a second notice
 * for it, or its classification replayed after a worker restart) while the
 * route has moved on to a resend.
 */
async function settleBounce(messageId: bigint, route: { id: bigint }, options: { retry: boolean; retryAfterMs?: number; failureReason: string; reason?: "relay_refused" | "delivery_retries_exhausted" }): Promise<"settled" | "uncorrelated" | "unchanged"> {
	const bounced = await AbuseRepository.settleCorrelatedEmailBounce({ inboundMessageId: messageId, ...options });
	if (bounced.settled) return "settled";
	if (bounced.stale) return "unchanged";
	// A refusal by our own relay is no answer of the provider's, correlated or not.
	const relay = options.reason === "relay_refused";
	const ended = await AbuseRepository.transitionRouteStatus({
		routeId: route.id,
		from: "awaiting_provider_reply",
		to: relay ? "delivery_failed" : "provider_rejected",
		data: { reason: relay ? "uncorrelated_relay_refusal" : "uncorrelated_provider_bounce" },
	});
	return ended ? "uncorrelated" : "unchanged";
}

/**
 * Report to the next published abuse contact after a mailbox permanently
 * rejected the report: the first of `contacts` (by default the bounced
 * route's own fallbacks) without a route on this target yet. The new route is
 * found the way the bounced one was, carries the remaining contacts, and
 * records every mailbox that failed before it (`bouncedEmails`), so a chain
 * of dead mailboxes is walked one bounce at a time and an upstream's mail can
 * name them.
 */
export async function routeToNextContact(bouncedRouteId: bigint, contacts?: readonly JsonRecord[]): Promise<bigint | undefined> {
	return routeToContact(bouncedRouteId, {
		...(contacts ? { contacts } : {}),
		why: (bounced) => {
			const contact = routeContact(bounced.resolverProvenance);
			const earlier = contact.bouncedEmails;
			const bouncedEmails = [...new Set([...(Array.isArray(earlier) ? earlier.filter((email) => typeof email === "string") : []), ...(bounced.verifiedEmail ? [bounced.verifiedEmail] : [])])];
			// A contact an escalation reached stays one when its mailbox bounces, so it does not climb on its own.
			return { reason: "fallback_after_permanent_bounce", bouncedRouteId: bounced.id.toString(), bouncedEmails, ...(contact.escalation ? { escalation: contact.escalation } : {}) };
		},
	});
}

type FallbackContact = ReturnType<typeof fallbackContactsOf>[number];

/**
 * Report the target to a contact of `from`'s chain that no route of the
 * target reaches yet: the first one, or the first `choose` accepts. The rest
 * stay the new route's own fallbacks, and `why` records on its contact why
 * the report moved on (a bounce, an escalation). Returns the new route.
 */
export async function routeToContact(fromRouteId: bigint, options: {
	contacts?: readonly JsonRecord[];
	choose?: (contact: FallbackContact) => boolean;
	why: (from: AbuseProviderRoute) => JsonRecord;
	now?: Date;
}): Promise<bigint | undefined> {
	const from = await AbuseRepository.getRoute(fromRouteId);
	if (!from || from.routeType !== "email") return undefined;
	const reached = (await AbuseRepository.listRoutes(from.reportId)).filter((route) => route.targetId === from.targetId).map((route) => route.verifiedEmail);
	const remaining = remainingContacts(from.resolverProvenance, reached, options.contacts);
	const next = remaining.find(options.choose ?? (() => true));
	if (!next) return undefined;
	const target = await AbuseRepository.getTarget(from.targetId);
	const providerName = (typeof next.organization === "string" ? next.organization : undefined)
		?? (typeof next.entityName === "string" ? next.entityName : undefined)
		?? `Abuse contact for ${target?.normalizedTarget ?? "the target"}`;
	const provenance = withRouteContact(from.resolverProvenance, { ...next, ...options.why(from) }, remaining.filter((contact) => contact !== next));
	// BGP-connected networks require operator approval before anything goes out.
	if (asRecord(next.transit)) {
		const drafted = await draftBgpContactRoute({
			reportId: from.reportId,
			targetId: from.targetId,
			email: next.email,
			providerName,
			provenance,
			snapshot: from.resolutionSnapshot,
			...(options.now ? { now: options.now } : {}),
		});
		return drafted?.id;
	}
	const routeInput = contactRoute({
		email: next.email,
		providerName,
		provenance,
		snapshot: from.resolutionSnapshot,
	});
	const route = await AbuseRepository.upsertResolvedRoute(from.targetId, routeInput);
	if (route.status !== "verified") return route.id;
	await queueRouteDelivery(route);
	await AbuseRepository.recomputeReportStatus(route.reportId);
	return route.id;
}

/** The route the report moved on to after `bounced`'s mailbox failed, if any. */
export async function nextContactRoute(bounced: Pick<AbuseProviderRoute, "id" | "reportId">): Promise<AbuseProviderRoute | undefined> {
	return (await AbuseRepository.listRoutes(bounced.reportId)).find((route) => routeContact(route.resolverProvenance).bouncedRouteId === bounced.id.toString());
}

export async function monitorProviderReply(routeId: bigint): Promise<void> {
	const route = await AbuseRepository.getRoute(routeId);
	if (!route || route.status !== "awaiting_provider_reply") return;
	// IMAP continuously creates concrete reply-classification jobs. Silence
	// is not a reason to escalate to a portal or change the route state.
	await AbuseRepository.recomputeReportStatus(route.reportId);
}
