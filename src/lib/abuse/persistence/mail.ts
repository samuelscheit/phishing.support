import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";

import { serviceIdentity } from "../../network/service_identity";
import { getDb, type Transaction } from "../../db";
import { generateId, idList } from "../../db/ids";
import { abuseCaseTag, isReplyOrForwardSubject, providerApiCorrelationKey, subjectRepeats } from "../mail/correlation";
import { jobs, abuseMailMessages, abuseProviderRoutes, abuseProviderRuns, abuseReports, type AbuseMailClassification, type AbuseMailMessage, type AbuseProviderRoute } from "../schema";
import { registrableDomain } from "../security/security";
import { insertQueuedJob } from "./jobs";
import { insertArtifact, now, recordEvent } from "./shared";

class DuplicateInboundMailError extends Error {
	readonly code = "duplicate_inbound_abuse_mail";
}

/**
 * The immutable inbound-message record and its one classifier job form a
 * single durable unit. A completed/failed job is still a record of that
 * message's classification attempt, so duplicate IMAP delivery must not
 * create a second classifier run.
 */
function ensureInboundReplyClassificationInTransaction(tx: Transaction, message: {
	id: bigint;
	reportId: bigint;
	routeId: bigint;
	direction: string;
}) {
	if (message.direction !== "inbound") return;
	const dedupeKey = `classify-abuse-mail:${message.id.toString()}`;
	const existing = tx
		.select({ id: jobs.id })
		.from(jobs)
		.where(eq(jobs.dedupeKey, dedupeKey))
		.get();
	if (existing) return;
	insertQueuedJob(tx, { jobType: "classify_provider_reply", reportId: message.reportId, routeId: message.routeId, payload: { messageId: message.id.toString() }, dedupeKey });
}

/** Ensure a recovered/duplicate inbound message has its durable classifier job. */
export async function ensureInboundReplyClassification(messageId: bigint): Promise<void> {
	const db = await getDb();
	await db.transaction(
		(tx) => {
			const message = tx.select().from(abuseMailMessages).where(eq(abuseMailMessages.id, messageId)).get();
			if (message) ensureInboundReplyClassificationInTransaction(tx, message);
		},
		{ behavior: "immediate" },
	);
}

export async function createOutboundMail(params: {
	reportId: bigint;
	routeId: bigint;
	runId: bigint;
	fromAddress: string;
	toAddresses: string[];
	subject: string;
	textBody: string;
	messageId: string;
	inReplyTo?: string;
	references?: string[];
	replyAddress: string;
	correlationKey: string;
	rawArtifactId: bigint;
	attachmentArtifactIds: bigint[];
}): Promise<bigint> {
	const db = await getDb();
	const id = generateId();
	await db.insert(abuseMailMessages).values({
		id,
		reportId: params.reportId,
		routeId: params.routeId,
		runId: params.runId,
		direction: "outbound",
		kind: "report",
		status: "pending",
		fromAddress: params.fromAddress,
		toAddresses: params.toAddresses,
		subject: params.subject,
		textBody: params.textBody,
		messageId: params.messageId,
		...(params.inReplyTo ? { inReplyTo: params.inReplyTo } : {}),
		...(params.references?.length ? { references: params.references } : {}),
		replyAddress: params.replyAddress,
		correlationKey: params.correlationKey,
		rawArtifactId: params.rawArtifactId,
		attachmentArtifactIds: params.attachmentArtifactIds.map(String),
		processingAttempts: 0,
		occurredAt: now(),
		createdAt: now(),
		updatedAt: now(),
	});
	return id;
}

/**
 * Record an answer filed through a provider's own form, as `pending` right
 * before the request that files it; `settleOutboundMail` settles it. Its
 * correlation key makes it the answer's idempotency marker, as an email's is.
 */
export async function createOutboundProviderMessage(params: {
	reportId: bigint;
	routeId: bigint;
	runId: bigint;
	to: string;
	subject: string;
	textBody: string;
	correlationKey: string;
	attachmentArtifactIds?: bigint[];
}): Promise<bigint> {
	const db = await getDb();
	const id = generateId();
	await db.insert(abuseMailMessages).values({
		id,
		reportId: params.reportId,
		routeId: params.routeId,
		runId: params.runId,
		direction: "outbound",
		kind: "provider_form",
		status: "pending",
		fromAddress: serviceIdentity.mailbox,
		toAddresses: [params.to],
		subject: params.subject,
		textBody: params.textBody,
		correlationKey: params.correlationKey,
		attachmentArtifactIds: (params.attachmentArtifactIds ?? []).map(String),
		processingAttempts: 0,
		occurredAt: now(),
		createdAt: now(),
		updatedAt: now(),
	});
	return id;
}

/**
 * Settle an outbound MIME record without allowing a late sender completion
 * to overwrite a correlated delivery failure. A successful SMTP return may
 * race an inbound bounce, so `sent` is legal only from `pending`; a known
 * failure can supersede either pre-send or sent state.
 */

export async function settleOutboundMail(params: { messageId: bigint; status: "sent" | "failed"; error?: string }): Promise<boolean> {
	const db = await getDb();
	const expected = params.status === "sent" ? ["pending"] : ["pending", "sent"];
	const updated = await db
		.update(abuseMailMessages)
		.set({ status: params.status, error: params.error, occurredAt: now(), updatedAt: now() })
		.where(
			and(
				eq(abuseMailMessages.id, params.messageId),
				eq(abuseMailMessages.direction, "outbound"),
				inArray(abuseMailMessages.status, expected),
			),
		)
		.returning({ id: abuseMailMessages.id })
		.get();
	return Boolean(updated);
}

export async function getOutboundMailForRun(runId: bigint) {
	const db = await getDb();
	return db
		.select()
		.from(abuseMailMessages)
		.where(and(eq(abuseMailMessages.runId, runId), eq(abuseMailMessages.direction, "outbound")))
		.orderBy(desc(abuseMailMessages.createdAt))
		.limit(1)
		.get();
}

/** List all correspondence for one abuse report in timeline order. */
export async function listMailForReport(reportId: bigint | readonly bigint[]) {
	const db = await getDb();
	return db
		.select()
		.from(abuseMailMessages)
		.where(inArray(abuseMailMessages.reportId, idList(reportId)))
		.orderBy(asc(abuseMailMessages.occurredAt), asc(abuseMailMessages.createdAt))
		.all();
}

/**
 * Find the one route an inbound message answers. `matched` means the message
 * named at least one of our reply identities or outbound Message-IDs; it is
 * then never treated as new intake, even when the match is ambiguous.
 */
export async function findCorrelatedInboundRoute(params: { recipients: string[]; inReplyTo?: string; references?: string[] }): Promise<{
	route: AbuseProviderRoute | undefined;
	matched: boolean;
}> {
	const db = await getDb();
	const candidateRouteIds = new Set<bigint>();
	if (params.recipients.length > 0) {
		const byReplyAddress = await db
			.select({ routeId: abuseMailMessages.routeId })
			.from(abuseMailMessages)
			.where(and(eq(abuseMailMessages.direction, "outbound"), inArray(abuseMailMessages.replyAddress, params.recipients)));
		for (const row of byReplyAddress) candidateRouteIds.add(row.routeId);
	}
	const refs = [...new Set([params.inReplyTo, ...(params.references ?? [])].filter((value): value is string => Boolean(value)))];
	if (refs.length > 0) {
		const byMessageId = await db
			.select({ routeId: abuseMailMessages.routeId })
			.from(abuseMailMessages)
			.where(and(eq(abuseMailMessages.direction, "outbound"), inArray(abuseMailMessages.messageId, refs)));
		for (const row of byMessageId) candidateRouteIds.add(row.routeId);
	}
	if (candidateRouteIds.size !== 1) return { route: undefined, matched: candidateRouteIds.size > 0 };
	const routeId = [...candidateRouteIds][0];
	return {
		route: db.select().from(abuseProviderRoutes).where(eq(abuseProviderRoutes.id, routeId)).get(),
		matched: true,
	};
}

type OutboundRouteMail = {
	routeId: bigint;
	reportId: bigint;
	kind: AbuseMailMessage["kind"];
	subject: string | null;
	inReplyTo: string | null;
	references: string[];
	toAddresses: string[];
};

/**
 * Only an outbound message whose subject we originally authored (an initial
 * report, never a follow-up reply echoing a provider's generic auto-reply
 * subject like `"Re: Thank you for reporting abuse on Google Cloud Platform"`)
 * is safe to match on subject alone.
 */
function isAuthoredOutboundSubject(message: Pick<OutboundRouteMail, "kind" | "inReplyTo" | "references" | "subject">): boolean {
	return message.kind === "report"
		&& !message.inReplyTo
		&& message.references.length === 0
		&& !isReplyOrForwardSubject(message.subject);
}

/**
 * Routes whose outbound abuse email went to `sender`'s mailbox or, for
 * helpdesks that answer from another address, its registrable domain, or
 * else the same organization under another TLD (Contabo takes reports at
 * abuse@contabo.de and answers from no-reply@contabo.com). Only routes that
 * actually received our mail are candidates; the reply must still name the
 * report by case tag, case URL or our exact subject.
 */
function emailedRoutesForSender(
	tx: Transaction,
	sender: string,
	options: { reportIds?: bigint[]; authoredSubjectOnly?: boolean } = {},
): OutboundRouteMail[] {
	const domain = registrableDomain(sender.slice(sender.lastIndexOf("@") + 1));
	const filters = [eq(abuseMailMessages.direction, "outbound"), inArray(abuseMailMessages.status, ["sent", "failed"])];
	if (options.reportIds) filters.push(inArray(abuseMailMessages.reportId, options.reportIds));
	let outbound: OutboundRouteMail[] = tx
		.select({
			routeId: abuseMailMessages.routeId,
			reportId: abuseMailMessages.reportId,
			kind: abuseMailMessages.kind,
			subject: abuseMailMessages.subject,
			inReplyTo: abuseMailMessages.inReplyTo,
			references: abuseMailMessages.references,
			toAddresses: abuseMailMessages.toAddresses,
		})
		.from(abuseMailMessages)
		.where(and(...filters))
		.all();
	if (options.authoredSubjectOnly) outbound = outbound.filter(isAuthoredOutboundSubject);
	const exact = outbound.filter((message) => message.toAddresses.includes(sender));
	if (exact.length > 0) return exact;
	if (!domain) return [];
	const recipientDomains = (message: { toAddresses: string[] }) => message.toAddresses.map((recipient) => registrableDomain(recipient.slice(recipient.lastIndexOf("@") + 1)));
	const sameDomain = outbound.filter((message) => recipientDomains(message).includes(domain));
	if (sameDomain.length > 0) return sameDomain;
	const organization = domainOrganization(domain);
	return outbound.filter((message) => recipientDomains(message).some((recipient) => recipient !== undefined && domainOrganization(recipient) === organization));
}

/** The name a registrable domain carries under its public suffix: `contabo` of contabo.de and contabo.com. */
function domainOrganization(registrable: string): string {
	return registrable.slice(0, registrable.indexOf("."));
}

function soleRoute(tx: Transaction, routeIds: Iterable<bigint>): AbuseProviderRoute | undefined {
	const unique = [...new Set(routeIds)];
	return unique.length === 1 ? tx.select().from(abuseProviderRoutes).where(eq(abuseProviderRoutes.id, unique[0])).get() : undefined;
}

/**
 * Correlate a reply that carries no threading headers, as most helpdesks
 * send them. The sender must be authenticated and must be a mailbox (or the
 * domain of a mailbox) we emailed; the report is then named by our case tag
 * or quoted case URL, or else by our exact original subject. Anything that
 * leaves more than one route is ambiguous and attaches nowhere.
 */
export async function findReplyRouteForSender(params: {
	sender: string;
	caseTags: string[];
	submissionIds: bigint[];
	subject: string;
}): Promise<{ route: AbuseProviderRoute | undefined; matched: boolean }> {
	const db = await getDb();
	return db.transaction((tx) => {
		const reportIds = new Set<bigint>();
		if (params.submissionIds.length > 0) {
			for (const row of tx.select({ id: abuseReports.id }).from(abuseReports).where(inArray(abuseReports.submissionId, params.submissionIds)).all()) reportIds.add(row.id);
		}
		if (params.caseTags.length > 0) {
			// Case tags are derived from report IDs, so compare against the IDs
			// that actually emailed this sender instead of reversing the tag.
			for (const message of emailedRoutesForSender(tx, params.sender)) {
				if (params.caseTags.includes(abuseCaseTag(message.reportId))) reportIds.add(message.reportId);
			}
		}
		if (reportIds.size > 0) {
			const named = emailedRoutesForSender(tx, params.sender, { reportIds: [...reportIds] });
			// A report that mailed the sender several times (a campaign mail and its supplements) is narrowed by the subject the reply repeats.
			const answered = new Set(named.map((message) => message.routeId)).size > 1 ? named.filter((message) => subjectRepeats(params.subject, message.subject)) : named;
			return { route: soleRoute(tx, answered.map((message) => message.routeId)), matched: true };
		}
		if (!params.subject) return { route: undefined, matched: false };
		const bySubject = emailedRoutesForSender(tx, params.sender, { authoredSubjectOnly: true }).filter((message) =>
			subjectRepeats(params.subject, message.subject),
		);
		return { route: soleRoute(tx, bySubject.map((message) => message.routeId)), matched: bySubject.length > 0 };
	});
}

/**
 * The provider-submission route whose recorded receipt is one of these
 * provider confirmation IDs (for example a Netcraft submission ID).
 */
export async function findRouteByConfirmationId(params: { providerRegistryKeys: string[]; confirmationIds: string[] }): Promise<AbuseProviderRoute | undefined> {
	if (params.confirmationIds.length === 0) return undefined;
	const db = await getDb();
	return db.transaction((tx) => soleRoute(tx, tx
		.select({ routeId: abuseProviderRuns.routeId })
		.from(abuseProviderRuns)
		.innerJoin(abuseProviderRoutes, eq(abuseProviderRoutes.id, abuseProviderRuns.routeId))
		.where(and(inArray(abuseProviderRoutes.providerRegistryKey, params.providerRegistryKeys), inArray(abuseProviderRuns.confirmationId, params.confirmationIds)))
		.all()
		.map((run) => run.routeId)));
}

/**
 * The provider-submission route in `submitted` state whose run reported one
 * of these targets (for example the domain a NameSilo result names). More
 * than one such route is a match that names no single route.
 */
export async function findSubmittedRouteByTarget(params: { providerRegistryKeys: string[]; targets: string[] }): Promise<{ route: AbuseProviderRoute | undefined; matched: boolean }> {
	if (params.providerRegistryKeys.length === 0 || params.targets.length === 0) return { route: undefined, matched: false };
	const targetMatches = sql.join(params.targets.map((target) => {
		const normalized = target.toLowerCase();
		const suffix = `.${normalized}`;
		return sql`(lower(json_each.value) = ${normalized} or (length(json_each.value) > ${suffix.length} and substr(lower(json_each.value), -${suffix.length}) = ${suffix}))`;
	}), sql` or `);
	const db = await getDb();
	return db.transaction((tx) => {
		const routeIds = tx
			.select({ routeId: abuseProviderRuns.routeId })
			.from(abuseProviderRuns)
			.innerJoin(abuseProviderRoutes, eq(abuseProviderRoutes.id, abuseProviderRuns.routeId))
			.where(and(
				inArray(abuseProviderRoutes.providerRegistryKey, params.providerRegistryKeys),
				eq(abuseProviderRoutes.status, "submitted"),
				sql`exists (select 1 from json_each(${abuseProviderRuns.submittedTargets}) where ${targetMatches})`,
			))
			.all()
			.map((run) => run.routeId);
		return { route: soleRoute(tx, routeIds), matched: routeIds.length > 0 };
	});
}

/** The outbound message a delivery-status notification returned, by our own Message-ID. */
export async function findBouncedOutboundRoute(messageIds: string[]): Promise<AbuseProviderRoute | undefined> {
	if (messageIds.length === 0) return undefined;
	const db = await getDb();
	// Our generated Message-IDs are lowercase hex, as is the bounce parser's output.
	return db.transaction((tx) => soleRoute(tx, tx
		.select({ routeId: abuseMailMessages.routeId })
		.from(abuseMailMessages)
		.where(and(eq(abuseMailMessages.direction, "outbound"), inArray(abuseMailMessages.messageId, messageIds)))
		.all()
		.map((message) => message.routeId)));
}

/**
 * Record messages a provider returned from its own API on their route. The
 * provider's message ID is the correlation key, so a repeated fetch stores
 * nothing new. Returns the durable IDs of messages inserted by this call.
 */
export async function recordProviderCorrespondence(params: {
	route: AbuseProviderRoute;
	messages: Array<{ id: string; subject: string; body: string; recipient?: string; sentAt: Date; from: string; classification?: AbuseMailClassification }>;
}): Promise<Array<{ id: bigint; providerMessageId: string }>> {
	const db = await getDb();
	return db.transaction((tx) => {
		const created: Array<{ id: bigint; providerMessageId: string }> = [];
		for (const message of params.messages) {
			const correlationKey = providerApiCorrelationKey(params.route.providerRegistryKey, message.id);
			const existing = tx.select({ id: abuseMailMessages.id }).from(abuseMailMessages).where(eq(abuseMailMessages.correlationKey, correlationKey)).get();
			if (existing) continue;
			const timestamp = now();
			const id = generateId();
			tx.insert(abuseMailMessages).values({
				id,
				reportId: params.route.reportId,
				routeId: params.route.id,
				direction: "inbound",
				kind: "provider_api",
				status: "received",
				fromAddress: message.from,
				toAddresses: message.recipient ? [message.recipient] : [],
				subject: message.subject,
				textBody: message.body,
				correlationKey,
				classification: message.classification ?? null,
				processingAttempts: 0,
				occurredAt: message.sentAt,
				createdAt: timestamp,
				updatedAt: timestamp,
			}).run();
			recordEvent(tx, { reportId: params.route.reportId, routeId: params.route.id, eventType: "mail.provider_api_received", data: { providerMessageId: message.id } });
			created.push({ id, providerMessageId: message.id });
		}
		return created;
	}, { behavior: "immediate" });
}

/** Provider-API messages used to recover immutable event-driven follow-up jobs after a restart. */
export async function listProviderCorrespondence(providerRegistryKey: string) {
	const db = await getDb();
	return db
		.select({ message: abuseMailMessages })
		.from(abuseMailMessages)
		.innerJoin(abuseProviderRoutes, eq(abuseProviderRoutes.id, abuseMailMessages.routeId))
		.where(and(
			eq(abuseMailMessages.direction, "inbound"),
			eq(abuseMailMessages.kind, "provider_api"),
			eq(abuseProviderRoutes.providerRegistryKey, providerRegistryKey),
		))
		.all()
		.map(({ message }) => message);
}

/**
 * Persist one inbound IMAP delivery and every associated permanent artifact
 * in one transaction. The IMAP UID ledger is checked before any artifact is
 * written, so a repeated delivery cannot leave orphan raw-MIME or attachment
 * records behind. RFC Message-ID is also checked in the same transaction to
 * cover a provider copying one message to a different UID/mailbox.
 */

export async function persistInboundMailWithArtifacts(params: {
	reportId: bigint;
	routeId: bigint;
	kind: string;
	fromAddress?: string;
	toAddresses: string[];
	subject?: string;
	textBody?: string;
	messageId?: string;
	inReplyTo?: string;
	references?: string[];
	mailbox: string;
	uidValidity: number;
	uid: number;
	rawMime: { name: string; buffer: Buffer; metadata?: Record<string, unknown> };
	attachments: Array<{ name: string; mimeType: string; buffer: Buffer; metadata?: Record<string, unknown> }>;
	occurredAt?: Date;
}): Promise<{ id: bigint; created: boolean }> {
	const db = await getDb();
	try {
		return db.transaction(
			(tx) => {
				if (!Number.isSafeInteger(params.uidValidity) || params.uidValidity <= 0 || !Number.isSafeInteger(params.uid) || params.uid <= 0) {
					throw new Error("Inbound abuse mail requires a positive IMAP UID and UIDVALIDITY.");
				}
				const route = tx
					.select({ reportId: abuseProviderRoutes.reportId })
					.from(abuseProviderRoutes)
					.where(eq(abuseProviderRoutes.id, params.routeId))
					.get();
				if (!route || route.reportId !== params.reportId) throw new Error("Inbound abuse mail route does not belong to the supplied report.");
				const existing = tx
					.select({ id: abuseMailMessages.id, reportId: abuseMailMessages.reportId, routeId: abuseMailMessages.routeId, direction: abuseMailMessages.direction })
					.from(abuseMailMessages)
					.where(
						and(
							eq(abuseMailMessages.imapMailbox, params.mailbox),
							eq(abuseMailMessages.imapUidValidity, params.uidValidity),
							eq(abuseMailMessages.imapUid, params.uid),
						),
					)
					.get();
				if (existing) {
					ensureInboundReplyClassificationInTransaction(tx, existing);
					return { id: existing.id, created: false };
				}
				if (params.messageId) {
					const existingMessage = tx
						.select({ id: abuseMailMessages.id, reportId: abuseMailMessages.reportId, routeId: abuseMailMessages.routeId, direction: abuseMailMessages.direction })
						.from(abuseMailMessages)
						.where(and(eq(abuseMailMessages.direction, "inbound"), eq(abuseMailMessages.messageId, params.messageId)))
						.get();
					if (existingMessage) {
						ensureInboundReplyClassificationInTransaction(tx, existingMessage);
						return { id: existingMessage.id, created: false };
					}
				}

				const rawArtifactId = insertArtifact(tx, {
					reportId: params.reportId,
					routeId: params.routeId,
					name: params.rawMime.name,
					kind: "inbound_mail_mime",
					mimeType: "message/rfc822",
					buffer: params.rawMime.buffer,
					metadata: params.rawMime.metadata,
				});
				const attachmentArtifactIds = params.attachments.map((attachment) =>
					insertArtifact(tx, {
						reportId: params.reportId,
						routeId: params.routeId,
						name: attachment.name,
						kind: "inbound_mail_attachment",
						mimeType: attachment.mimeType,
						buffer: attachment.buffer,
						metadata: attachment.metadata,
					}),
				);
				const id = generateId();
				const timestamp = now();
				const inserted = tx
					.insert(abuseMailMessages)
					.values({
						id,
						reportId: params.reportId,
						routeId: params.routeId,
						direction: "inbound",
						kind: params.kind,
						status: "received",
						fromAddress: params.fromAddress,
						toAddresses: params.toAddresses,
						subject: params.subject,
						textBody: params.textBody,
						messageId: params.messageId,
						inReplyTo: params.inReplyTo,
						references: params.references ?? [],
						rawArtifactId,
						attachmentArtifactIds: attachmentArtifactIds.map(String),
						imapMailbox: params.mailbox,
						imapUidValidity: params.uidValidity,
						imapUid: params.uid,
						processingAttempts: 0,
						occurredAt: params.occurredAt ?? timestamp,
						createdAt: timestamp,
						updatedAt: timestamp,
					})
					.onConflictDoNothing()
					.returning({ id: abuseMailMessages.id })
					.get();
				if (!inserted) throw new DuplicateInboundMailError("Inbound abuse mail uniqueness race.");
				recordEvent(tx, { reportId: params.reportId, routeId: params.routeId, eventType: "mail.inbound_received", data: { kind: params.kind } });
				ensureInboundReplyClassificationInTransaction(tx, {
					id: inserted.id,
					reportId: params.reportId,
					routeId: params.routeId,
					direction: "inbound",
				});
				return { id: inserted.id, created: true };
			},
			{ behavior: "immediate" },
		);
	} catch (error) {
		if (!(error instanceof DuplicateInboundMailError)) throw error;
		const existingByUid = await getInboundMailByImap({ mailbox: params.mailbox, uidValidity: params.uidValidity, uid: params.uid });
		const existingByMessageId = params.messageId ? await getInboundMailByMessageId(params.messageId) : undefined;
		const existing = existingByUid ?? existingByMessageId;
		if (!existing) throw new Error("Inbound abuse mail uniqueness conflict could not be reconciled.");
		await ensureInboundReplyClassification(existing.id);
		return { id: existing.id, created: false };
	}
}

export async function getMailMessage(messageId: bigint) {
	const db = await getDb();
	return db.select().from(abuseMailMessages).where(eq(abuseMailMessages.id, messageId)).get();
}

async function getInboundMailByImap(params: { mailbox: string; uidValidity: number; uid: number }) {
	const db = await getDb();
	return db
		.select()
		.from(abuseMailMessages)
		.where(
			and(
				eq(abuseMailMessages.direction, "inbound"),
				eq(abuseMailMessages.imapMailbox, params.mailbox),
				eq(abuseMailMessages.imapUidValidity, params.uidValidity),
				eq(abuseMailMessages.imapUid, params.uid),
			),
		)
		.get();
}

export async function getInboundMailByMessageId(messageId: string) {
	const db = await getDb();
	return db
		.select()
		.from(abuseMailMessages)
		.where(and(eq(abuseMailMessages.direction, "inbound"), eq(abuseMailMessages.messageId, messageId)))
		.limit(1)
		.get();
}

export async function setMailClassification(messageId: bigint, classification: AbuseMailClassification, disposition?: string): Promise<void> {
	const db = await getDb();
	await db
		.update(abuseMailMessages)
		.set({ classification, disposition, processingAttempts: sql`${abuseMailMessages.processingAttempts} + 1`, updatedAt: now() })
		.where(eq(abuseMailMessages.id, messageId));
}

/**
 * Recent inbound notifications on submitted direct-provider routes whose
 * classification is contested, oldest first, for startup follow-up backfill
 * (e.g. a notification classified before a provider gained a supplement channel).
 */
export async function listContestedNotificationsSince(params: {
	providerRegistryKeys: readonly string[];
	classifications: readonly AbuseMailClassification[];
	since: Date;
}): Promise<Array<{ route: AbuseProviderRoute; message: typeof abuseMailMessages.$inferSelect }>> {
	if (!params.providerRegistryKeys.length || !params.classifications.length) return [];
	const db = await getDb();
	return db
		.select({ route: abuseProviderRoutes, message: abuseMailMessages })
		.from(abuseMailMessages)
		.innerJoin(abuseProviderRoutes, eq(abuseMailMessages.routeId, abuseProviderRoutes.id))
		.where(
			and(
				eq(abuseProviderRoutes.routeType, "provider_submission"),
				eq(abuseProviderRoutes.status, "submitted"),
				inArray(abuseProviderRoutes.providerRegistryKey, [...params.providerRegistryKeys]),
				eq(abuseMailMessages.direction, "inbound"),
				inArray(abuseMailMessages.kind, ["notification", "reply"]),
				inArray(abuseMailMessages.classification, [...params.classifications]),
				gte(abuseMailMessages.occurredAt, params.since),
			),
		)
		.orderBy(asc(abuseMailMessages.occurredAt), asc(abuseMailMessages.id))
		.all();
}
