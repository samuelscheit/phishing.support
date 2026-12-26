import { getDb, type Transaction } from "../../db";
import { saveRouteArtifactOnceInTransaction } from "../persistence/artifacts";
import { recomputeReportStatusInTransaction } from "../persistence/report_status";
import { upsertResolvedRouteInTransaction } from "../persistence/routes";
import { serviceIdentity } from "../../network/service_identity";
import { asRecord, text } from "../../util/values";
import { reportAccessSteps } from "../access_steps";
import { attachmentsAsText, refusesAttachedFiles } from "../mail/attachment_policy";
import { createAbuseEmailDraft, readVerifiedEmailDraft, verifiedEmailProviderPayload, type AbuseEmailDraftDependencies } from "../mail/draft";
import { approvalDraftOf, type ApprovalDraft } from "../persistence/approvals";
import { reportHref } from "../report_href";
import { AbuseRepository } from "../repository";
import { routeContact } from "../resolver/contact_chain";
import type { AbuseProviderRoute } from "../schema";
import { OperatorActionError } from "./operator_error";

/**
 * Mails nothing sends on its own: criminal referrals, preservation notices,
 * campaigns shared with CERTs,
 * escalations to BGP-connected networks and oversight bodies (`abuse/escalation`).
 * Each is a route of its report that waits in `awaiting_approval` with its
 * draft; the operator edits, approves or discards it, and an approved draft is
 * sent exactly as approved by the route's normal mail delivery.
 */

export { OperatorActionError } from "./operator_error";

const URL_IN_TEXT = /https?:\/\/[^\s<>'"`]+/gi;

/** Every http(s) URL a mail text names, without trailing punctuation. */
export function urlsIn(text: string): string[] {
	return [...new Set((text.match(URL_IN_TEXT) ?? []).map((url) => url.replace(/[),.;!?]+$/, "")))];
}

/** Store a drafted mail as a route of the report that waits for the operator's approval. */
export async function draftMailRoute(params: {
	targetId: bigint;
	routeKey: string;
	registryKey: string;
	recipient: string;
	recipientLabel: string;
	draft: { subject: string; body: string };
	provenance: Record<string, unknown>;
	/** What else the route's snapshot keeps: what kind of mail it is and what it covers. */
	snapshot: Record<string, unknown>;
	/** Check the recipient's latest filing history under the same lock as creating the draft. */
	beforeStore?: (tx: Transaction) => void;
	attachments?: readonly { name: string; mimeType: string; content: Buffer }[];
}): Promise<AbuseProviderRoute> {
	const approvalDraft: ApprovalDraft = { ...params.draft, recipientLabel: params.recipientLabel, allowedUrls: urlsIn(params.draft.body) };
	const db = await getDb();
	return db.transaction((tx) => {
		params.beforeStore?.(tx);
		const route = upsertResolvedRouteInTransaction(tx, params.targetId, {
			routeKey: params.routeKey,
			providerRegistryKey: params.registryKey,
			providerDisplayName: params.recipientLabel,
			routeType: "email",
			verifiedEmail: params.recipient,
			resolverProvenance: params.provenance,
			resolutionSnapshot: { ...params.snapshot, approvalDraft },
			status: "awaiting_approval",
		});
		for (const attachment of params.attachments ?? []) {
			saveRouteArtifactOnceInTransaction(tx, {
				reportId: route.reportId, routeId: route.id, targetId: route.targetId,
				name: attachment.name, kind: "referral_attachment", mimeType: attachment.mimeType, buffer: attachment.content,
			});
		}
		recomputeReportStatusInTransaction(tx, route.reportId);
		return route;
	}, { behavior: "immediate" });
}

function bgpApprovalReason(provenance: Record<string, unknown>, recipientLabel: string): string {
	const contact = routeContact(provenance);
	const transit = asRecord(contact.transit);
	const upstreamAsn = Number(transit?.upstreamAsn);
	const customerAsn = Number(transit?.customerAsn);
	const customerOrg = text(transit?.customerOrganization);
	const prefix = text(transit?.customerPrefix);
	const origin = Number.isSafeInteger(customerAsn)
		? `AS${customerAsn}${customerOrg ? ` (${customerOrg})` : ""}`
		: "the hosting network";
	const network = Number.isSafeInteger(upstreamAsn) ? `AS${upstreamAsn} (${recipientLabel})` : recipientLabel;
	const escalation = asRecord(contact.escalation);
	const fromProvider = text(escalation?.fromProvider);
	const fromEmail = text(escalation?.fromEmail);
	const bounced = Array.isArray(contact.bouncedEmails)
		? contact.bouncedEmails.filter((email): email is string => typeof email === "string")
		: [];
	const trigger = fromProvider
		? `${fromProvider}${fromEmail ? ` (${fromEmail})` : ""} has not acted`
		: bounced.length
			? `the published abuse ${bounced.length === 1 ? "mailbox" : "mailboxes"} (${bounced.join(", ")}) bounced`
			: "no published abuse contact was found on the allocation or origin ASN";
	return `${network} appeared adjacent to ${origin} in public BGP routing data${prefix ? ` for ${prefix}` : ""}, and ${trigger}. Confirm that ${recipientLabel} is an upstream transit provider rather than a BGP peer before approving.`;
}

/**
 * Draft a report to a BGP-connected network and hold it in `awaiting_approval`.
 * Public BGP AS-path adjacency cannot distinguish transit providers from peers,
 * so these reports are never sent automatically.
 */
export async function draftBgpContactRoute(params: {
	reportId: bigint;
	targetId: bigint;
	email: string;
	providerName: string;
	provenance: Record<string, unknown>;
	snapshot: Record<string, unknown>;
	now?: Date;
	draftDependencies?: AbuseEmailDraftDependencies;
}): Promise<AbuseProviderRoute | undefined> {
	const input = await AbuseRepository.getReportInput(params.reportId);
	const target = input?.targets.find((candidate) => candidate.id === params.targetId);
	if (!input || !target) return undefined;
	const evidence = input.evidenceArtifacts
		.slice(0, 15)
		.map((artifact) => ({ filename: artifact.name, mimeType: artifact.mimeType, content: artifact.blob }));
	const attachments = refusesAttachedFiles(params.email) ? attachmentsAsText(evidence) : evidence;
	const accessSteps = await reportAccessSteps(input.report.submissionId, target.observedUrls);
	const draft = await createAbuseEmailDraft({
		report: input.report,
		target,
		route: {
			providerDisplayName: params.providerName,
			resolverProvenance: params.provenance,
			resolutionSnapshot: params.snapshot,
			createdAt: params.now ?? new Date(),
		},
		recipient: params.email,
		attachmentNames: attachments.map((attachment) => attachment.filename),
		attachmentMimeTypes: attachments.map((attachment) => attachment.mimeType),
		evidence: attachments,
		...(accessSteps.length ? { accessSteps } : {}),
	}, params.draftDependencies);
	const domain = params.email.slice(params.email.lastIndexOf("@") + 1);
	return draftMailRoute({
		targetId: params.targetId,
		routeKey: `email:${params.email}`,
		registryKey: `email:${domain}`,
		recipient: params.email,
		recipientLabel: draft.recipientLabel,
		draft: { subject: draft.subject, body: draft.body },
		provenance: params.provenance,
		snapshot: {
			...params.snapshot,
			escalationKind: "upstream",
			escalationReason: bgpApprovalReason(params.provenance, draft.recipientLabel),
		},
	});
}

/** A drafted mail waiting for approval, as the approvals page shows it. */
export type DraftedMailView = {
	routeId: string;
	draftRevision: number;
	/** What the mail is: an escalation's (`upstream`, `cert`, `dsa_notice`), a referral's (`complaint`, `supplement`, `preservation_notice`) or another campaign mail's (`sharing_report`, `sharing_supplement`). */
	kind: string;
	recipient: string;
	recipientLabel: string;
	subject: string;
	body: string;
	target: string;
	createdAt: string;
	/** Why the mail goes to its recipient, when the draft says so (escalations). */
	reason?: string;
	/** Where the mail's context is: the case of an escalation, the campaign of a referral (with its attachments). */
	context: { href: string; label: "case" | "campaign" };
};

/** Every drafted mail waiting for the operator, oldest first. */
export async function listDraftedMails(): Promise<DraftedMailView[]> {
	const views: DraftedMailView[] = [];
	for (const { route, target, report } of await AbuseRepository.listRoutesAwaitingApproval()) {
		const draft = approvalDraftOf(route);
		if (!draft || !route.verifiedEmail) continue;
		const snapshot = route.resolutionSnapshot ?? {};
		const isEscalation = typeof snapshot.escalationKind === "string";
		const kind = isEscalation ? snapshot.escalationKind as string : [snapshot.referralMailKind, snapshot.brandMailKind, snapshot.sharingMailKind].find((value): value is string => typeof value === "string") ?? "mail";
		const context = report.campaignId
			? { href: `/operator/campaigns/${report.campaignId.toString()}`, label: "campaign" as const }
			: { href: reportHref(report), label: "case" as const };
		views.push({
			routeId: route.id.toString(),
			draftRevision: route.draftRevision,
			kind,
			recipient: route.verifiedEmail,
			recipientLabel: draft.recipientLabel,
			subject: draft.subject,
			body: draft.body,
			target,
			createdAt: route.createdAt.toISOString(),
			...(typeof snapshot.escalationReason === "string" ? { reason: snapshot.escalationReason } : {}),
			context,
		});
	}
	return views;
}

type DraftText = Pick<ApprovalDraft, "subject" | "body">;
export type ReviewedDraft = DraftText & { revision: number };

function draftConflict(route: AbuseProviderRoute): OperatorActionError {
	const { subject, body } = approvalDraftOf(route)!;
	return new OperatorActionError("This draft changed in another tab. Compare both versions before continuing.", {
		current: { subject, body, revision: route.draftRevision },
	});
}

async function requireDraftedMail(routeId: bigint, revision: number): Promise<AbuseProviderRoute> {
	const route = await AbuseRepository.getRoute(routeId);
	if (!route || !approvalDraftOf(route)) throw new OperatorActionError("This is not a drafted mail.");
	if (route.status !== "awaiting_approval") throw new OperatorActionError(`This mail is ${route.status}, not waiting for approval.`);
	if (route.draftRevision !== revision) throw draftConflict(route);
	return route;
}

async function commitReview(route: AbuseProviderRoute, decision: Parameters<typeof AbuseRepository.reviewDraftedRoute>[2]) {
	if (await AbuseRepository.reviewDraftedRoute(route.id, route.draftRevision, decision)) return;
	// Return the latest revision even when two requests passed validation together.
	await requireDraftedMail(route.id, route.draftRevision);
	throw new OperatorActionError("This draft is no longer deliverable.");
}

/**
 * The draft as it will be sent, checked by the same rules the sender applies
 * right before SMTP, so an approved mail is never refused at sending time.
 */
async function sendableDraft(route: AbuseProviderRoute, edited?: { subject: string; body: string }): Promise<ApprovalDraft> {
	const stored = approvalDraftOf(route)!;
	const draft: ApprovalDraft = edited
		? { subject: edited.subject.trim(), body: edited.body.replace(/\r\n/g, "\n").trim(), recipientLabel: stored.recipientLabel, allowedUrls: urlsIn(edited.body) }
		: stored;
	const input = await AbuseRepository.getReportInput(route.reportId);
	const target = input?.targets.find((candidate) => candidate.id === route.targetId);
	if (!input || !target) throw new OperatorActionError("The mail's report no longer exists.");
	const checked = readVerifiedEmailDraft(verifiedEmailProviderPayload({
		target: target.normalizedTarget,
		observedUrls: target.observedUrls,
		recipient: route.verifiedEmail!,
		email: { subject: draft.subject, body: draft.body, recipientLabel: draft.recipientLabel },
	}), {
		recipient: route.verifiedEmail!,
		description: input.report.description,
		target: target.normalizedTarget,
		observedUrls: target.observedUrls,
		allowedUrls: [serviceIdentity.url, ...draft.allowedUrls],
	});
	if (!checked) throw new OperatorActionError("The mail cannot be sent as written: the subject must be at most 400 and the body at most 20,000 characters, without control characters, and every link must be a public http(s) URL.");
	return draft;
}

export async function saveDraftedMail(routeId: bigint, edited: ReviewedDraft): Promise<ReviewedDraft> {
	const route = await requireDraftedMail(routeId, edited.revision);
	const draft = await sendableDraft(route, edited);
	await commitReview(route, { action: "save", draft });
	return { subject: draft.subject, body: draft.body, revision: route.draftRevision + 1 };
}

/** Approve the revision the operator read, optionally with their final edits. */
export async function approveDraftedMail(routeId: bigint, reviewed: ReviewedDraft | { revision: number }): Promise<void> {
	const route = await requireDraftedMail(routeId, reviewed.revision);
	await commitReview(route, { action: "approve", draft: await sendableDraft(route, "subject" in reviewed ? reviewed : undefined) });
}

export async function discardDraftedMail(routeId: bigint, revision: number): Promise<void> {
	await commitReview(await requireDraftedMail(routeId, revision), { action: "discard" });
}
