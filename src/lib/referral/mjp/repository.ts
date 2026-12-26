import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, isNull, lte, notInArray, or, sql } from "drizzle-orm";

import { OperatorActionError } from "../../abuse/approval/operator_error";
import { assertCurrentFiling, FilingReviewRequired, readDocument, storeDocuments, REVIEW_LIFETIME_MS, type PreparedDocuments } from "./documents";
import { filingsByCampaign } from "./history";
import { assertFilingSelection, filingCoverage } from "../filing";
import type { MjpPdfKind } from "../pdf/types";
import { getDb } from "../../db";
import { generateId } from "../../db/ids";
import { mjpSessions, mjpSubmissions, type MjpSession, type MjpSessionStatus, type MjpSubmission, type MjpSubmissionKind, type MjpSubmissionStatus } from "./schema";

const SESSION_ROW_ID = 1;
// An expired upload can be repeated until a durable message ID reserves the final send.
const UPLOAD_LEASE_MS = 10 * 60_000;
const awaitingReceipt = () => and(
	isNotNull(mjpSubmissions.messageUuid),
	inArray(mjpSubmissions.status, ["sending", "sent", "failed"]),
	or(isNull(mjpSubmissions.remoteStatus), notInArray(mjpSubmissions.remoteStatus, ["SENT", "FAILED"])),
);
const awaitingReceiptDetail = () => and(
	isNotNull(mjpSubmissions.messageUuid),
	eq(mjpSubmissions.status, "sent"),
	eq(mjpSubmissions.remoteStatus, "SENT"),
	or(
		and(
			isNull(mjpSubmissions.sentAt),
			sql`coalesce(json_extract(${mjpSubmissions.receiptMeta}, '$.receiptDetailSynced'), 0) != 1`,
		),
		eq(sql`json_extract(${mjpSubmissions.receiptMeta}, '$.receiptDetailPending')`, 1),
	),
);

/**
 * Public, cookie-free representation of the operator's MJP session.
 * Never includes `jsessionId` or `xsrfToken`.
 */
export type MjpSessionPublicView = {
	status: MjpSessionStatus;
	userDisplayName?: string;
	userSafeId?: string;
	inactivityTimeout?: number;
	absoluteTimeout?: number;
	lastKeepAliveAt?: string;
	lastError?: string;
	incomingCount: number;
	incomingUnreadCount: number;
	latestIncomingAt?: string;
	lastIncomingSyncAt?: string;
	updatedAt?: string;
};

export type MjpSubmissionView = {
	id: string;
	campaignId: string;
	authorityId: string;
	authorityName: string;
	readerSafeId?: string;
	kind: MjpSubmissionKind;
	subject: string;
	messageUuid?: string;
	status: MjpSubmissionStatus;
	remoteStatus?: string;
	caseReference?: string;
	attachmentNames: string[];
	approvalHash?: string;
	reviewExpiresAt?: string;
	documents: Array<{ kind: MjpPdfKind; fileName: string; sha256: string }>;
	newSites: string[];
	siteCount: number;
	receiptMeta?: Record<string, unknown>;
	sentAt?: string;
	lastSyncedAt?: string;
	lastError?: string;
	createdAt: string;
	updatedAt: string;
};

export function toPublicSessionView(row: MjpSession | undefined): MjpSessionPublicView {
	if (!row) {
		return { status: "disconnected", incomingCount: 0, incomingUnreadCount: 0 };
	}
	return {
		status: row.status,
		...(row.userDisplayName ? { userDisplayName: row.userDisplayName } : {}),
		...(row.userSafeId ? { userSafeId: row.userSafeId } : {}),
		...(row.inactivityTimeout !== null ? { inactivityTimeout: row.inactivityTimeout } : {}),
		...(row.absoluteTimeout !== null ? { absoluteTimeout: row.absoluteTimeout } : {}),
		...(row.lastKeepAliveAt ? { lastKeepAliveAt: row.lastKeepAliveAt.toISOString() } : {}),
		...(row.lastError ? { lastError: row.lastError } : {}),
		incomingCount: row.incomingCount,
		incomingUnreadCount: row.incomingUnreadCount,
		...(row.latestIncomingAt ? { latestIncomingAt: row.latestIncomingAt.toISOString() } : {}),
		...(row.lastIncomingSyncAt ? { lastIncomingSyncAt: row.lastIncomingSyncAt.toISOString() } : {}),
		updatedAt: row.updatedAt.toISOString(),
	};
}

export function toSubmissionView(row: MjpSubmission): MjpSubmissionView {
	return {
		id: row.id.toString(),
		campaignId: row.campaignId.toString(),
		authorityId: row.authorityId,
		authorityName: row.authorityName,
		...(row.readerSafeId ? { readerSafeId: row.readerSafeId } : {}),
		kind: row.kind,
		subject: row.subject,
		...(row.messageUuid ? { messageUuid: row.messageUuid } : {}),
		status: row.status,
		...(row.remoteStatus ? { remoteStatus: row.remoteStatus } : {}),
		...(row.caseReference ? { caseReference: row.caseReference } : {}),
		attachmentNames: row.attachmentNames,
		...(row.status === "prepared" ? { reviewExpiresAt: new Date(row.createdAt.getTime() + REVIEW_LIFETIME_MS).toISOString() } : {}),
		...(row.approvedFiling ? { approvalHash: row.approvedFiling.sha256 } : {}),
		documents: row.approvedFiling?.documents.map(({ kind, fileName, sha256 }) => ({ kind, fileName, sha256 })) ?? [],
		newSites: row.approvedFiling?.sites.filter((site) => site.newlyReported).map((site) => site.url) ?? [],
		siteCount: row.siteCount,
		...(row.receiptMeta ? { receiptMeta: row.receiptMeta } : {}),
		...(row.sentAt ? { sentAt: row.sentAt.toISOString() } : {}),
		...(row.lastSyncedAt ? { lastSyncedAt: row.lastSyncedAt.toISOString() } : {}),
		...(row.lastError ? { lastError: row.lastError } : {}),
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
}

export const MjpRepository = {
	async getSessionRow(): Promise<MjpSession | undefined> {
		const db = await getDb();
		return db.select().from(mjpSessions).where(eq(mjpSessions.id, SESSION_ROW_ID)).get();
	},

	async getSessionPublic(): Promise<MjpSessionPublicView> {
		return toPublicSessionView(await this.getSessionRow());
	},

	async saveSession(values: {
		jsessionId: string;
		xsrfToken: string;
		userDisplayName: string | null;
		userSafeId: string | null;
		inactivityTimeout: number | null;
		absoluteTimeout: number | null;
		lastKeepAliveAt: Date | null;
		status: MjpSessionStatus;
		lastError: string | null;
		now?: Date;
	}): Promise<MjpSession> {
		const db = await getDb();
		const updatedAt = values.now ?? new Date();
		const row = {
			id: SESSION_ROW_ID,
			jsessionId: values.jsessionId,
			xsrfToken: values.xsrfToken,
			userDisplayName: values.userDisplayName,
			userSafeId: values.userSafeId,
			inactivityTimeout: values.inactivityTimeout,
			absoluteTimeout: values.absoluteTimeout,
			lastKeepAliveAt: values.lastKeepAliveAt,
			status: values.status,
			lastError: values.lastError,
			updatedAt,
		};
		await db
			.insert(mjpSessions)
			.values(row)
			.onConflictDoUpdate({
				target: mjpSessions.id,
				set: {
					jsessionId: row.jsessionId,
					xsrfToken: row.xsrfToken,
					userDisplayName: row.userDisplayName,
					userSafeId: row.userSafeId,
					inactivityTimeout: row.inactivityTimeout,
					absoluteTimeout: row.absoluteTimeout,
					lastKeepAliveAt: row.lastKeepAliveAt,
					status: row.status,
					lastError: row.lastError,
					updatedAt: row.updatedAt,
				},
			});
		return (await this.getSessionRow())!;
	},

	async updateSessionTokens(jsessionId: string, xsrfToken: string, now = new Date()): Promise<void> {
		const db = await getDb();
		await db
			.update(mjpSessions)
			.set({ jsessionId, xsrfToken, updatedAt: now })
			.where(eq(mjpSessions.id, SESSION_ROW_ID));
	},

	async updateSessionKeepAlive(params: {
		inactivityTimeout: number | null;
		absoluteTimeout: number | null;
		lastKeepAliveAt: Date;
		jsessionId?: string;
		xsrfToken?: string;
	}): Promise<void> {
		const db = await getDb();
		await db
			.update(mjpSessions)
			.set({
				inactivityTimeout: params.inactivityTimeout,
				absoluteTimeout: params.absoluteTimeout,
				lastKeepAliveAt: params.lastKeepAliveAt,
				status: "active",
				lastError: null,
				...(params.jsessionId ? { jsessionId: params.jsessionId } : {}),
				...(params.xsrfToken ? { xsrfToken: params.xsrfToken } : {}),
				updatedAt: params.lastKeepAliveAt,
			})
			.where(eq(mjpSessions.id, SESSION_ROW_ID));
	},

	async markSessionExpired(reason: string, now = new Date()): Promise<void> {
		const db = await getDb();
		await db
			.update(mjpSessions)
			.set({ status: "expired", lastError: reason, updatedAt: now })
			.where(eq(mjpSessions.id, SESSION_ROW_ID));
	},

	async disconnectSession(now = new Date()): Promise<void> {
		const db = await getDb();
		await db
			.insert(mjpSessions)
			.values({
				id: SESSION_ROW_ID,
				jsessionId: "",
				xsrfToken: "",
				userDisplayName: null,
				userSafeId: null,
				inactivityTimeout: null,
				absoluteTimeout: null,
				lastKeepAliveAt: null,
				status: "disconnected",
				lastError: null,
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: mjpSessions.id,
				set: {
					jsessionId: "",
					xsrfToken: "",
					inactivityTimeout: null,
					absoluteTimeout: null,
					status: "disconnected",
					lastError: null,
					updatedAt: now,
				},
			});
	},

	async updateIncomingSummary(params: {
		incomingCount: number;
		incomingUnreadCount: number;
		latestIncomingAt: Date | null;
		syncedAt: Date;
	}): Promise<void> {
		const db = await getDb();
		await db
			.update(mjpSessions)
			.set({
				incomingCount: params.incomingCount,
				incomingUnreadCount: params.incomingUnreadCount,
				latestIncomingAt: params.latestIncomingAt,
				lastIncomingSyncAt: params.syncedAt,
				updatedAt: params.syncedAt,
			})
			.where(eq(mjpSessions.id, SESSION_ROW_ID));
	},

	async savePreview(params: {
		campaignId: bigint;
		authorityId: string;
		authorityName: string;
		readerSafeId: string | null;
		kind: MjpSubmissionKind;
		now: Date;
		documents: PreparedDocuments;
	}): Promise<MjpSubmission> {
		const db = await getDb();
		const { documents, now, ...identity } = params;
		const { sites, parentFiling, subject, caseReference, caseReferenceSource } = documents;
		return db.transaction((tx) => {
			assertFilingSelection(tx, { ...identity, sites, parentFiling, caseReference, caseReferenceSource });
			const row = { ...identity, subject, caseReference };
			const approvedFiling = storeDocuments(tx, row, documents);
			return tx.insert(mjpSubmissions).values({
				...row, id: generateId(), status: "prepared", approvedFiling, createdAt: now, updatedAt: now,
				attachmentNames: documents.pdfs.map((pdf) => pdf.fileName),
				...filingCoverage(sites), receiptMeta: parentFiling ? { parentFiling } : null,
			}).returning().get();
		}, { behavior: "immediate" });
	},

	/** The operator approves the exact reviewed manifest once. New sites are for the next filing. */
	async approvePrepared(params: { campaignId: bigint; id: bigint; approvalHash: string; manual: boolean; now: Date }): Promise<MjpSubmission> {
		const db = await getDb();
		return db.transaction((tx) => {
			const row = tx.select().from(mjpSubmissions).where(and(
				eq(mjpSubmissions.id, params.id), eq(mjpSubmissions.campaignId, params.campaignId),
				eq(mjpSubmissions.status, "prepared"), isNull(mjpSubmissions.messageUuid),
			)).get();
			if (!row || row.approvedFiling?.sha256 !== params.approvalHash) {
				throw new FilingReviewRequired("This review is no longer current. Reload the filing.");
			}
			const filing = assertCurrentFiling(tx, row);
			if (!params.manual && !filing.readerSafeId) throw new FilingReviewRequired("Choose the recipient SAFE-ID before preparing this filing.");
			return tx.update(mjpSubmissions).set({
				status: params.manual ? "sent" : "queued",
				remoteStatus: params.manual ? "MANUAL" : null,
				sentAt: params.manual ? params.now : null, updatedAt: params.now,
			}).where(eq(mjpSubmissions.id, row.id)).returning().get();
		}, { behavior: "immediate" });
	},

	async readApprovedPdf(id: bigint, kind: MjpPdfKind) {
		const row = await this.getSubmission(id);
		if (!row) throw new FilingReviewRequired("Filing not found.");
		return readDocument(row, kind);
	},

	async getSubmission(id: bigint): Promise<MjpSubmission | undefined> {
		const db = await getDb();
		return db.select().from(mjpSubmissions).where(eq(mjpSubmissions.id, id)).get();
	},

	async listSubmissionsForCampaign(campaignId: bigint): Promise<MjpSubmission[]> {
		return (await filingsByCampaign([campaignId])).get(campaignId) ?? [];
	},

	async listQueuedSubmissions(now: Date): Promise<MjpSubmission[]> {
		const db = await getDb();
		db.update(mjpSubmissions).set({ status: "queued", dispatchToken: null, updatedAt: now })
			.where(and(
				eq(mjpSubmissions.status, "sending"), isNull(mjpSubmissions.messageUuid),
				lte(mjpSubmissions.updatedAt, new Date(now.getTime() - UPLOAD_LEASE_MS)),
			)).run();
		return db
			.select()
			.from(mjpSubmissions)
			.where(eq(mjpSubmissions.status, "queued"))
			.orderBy(mjpSubmissions.createdAt, mjpSubmissions.id)
			.all();
	},

	async listSyncableSubmissions(): Promise<MjpSubmission[]> {
		const db = await getDb();
		return db
			.select()
			.from(mjpSubmissions)
			.where(or(awaitingReceipt(), awaitingReceiptDetail()))
			.orderBy(desc(mjpSubmissions.createdAt))
			.all();
	},

	/** A later or parallel sync must never demote a terminal receipt. */
	async recordReceipt(id: bigint, messageUuid: string, receipt: {
		remoteStatus: string;
		status: MjpSubmissionStatus;
		receiptMeta: Record<string, unknown>;
		sentAt?: Date | null;
		lastError: string | null;
	}, now: Date): Promise<boolean> {
		const db = await getDb();
		const { sentAt, ...rest } = receipt;
		return db.update(mjpSubmissions)
			.set({ ...rest, ...(sentAt ? { sentAt } : {}), dispatchToken: null, updatedAt: now, lastSyncedAt: now })
			.where(and(eq(mjpSubmissions.id, id), eq(mjpSubmissions.messageUuid, messageUuid), awaitingReceipt()))
			.returning({ id: mjpSubmissions.id }).get() !== undefined;
	},

	/** Backfill missing detail metadata (e.g. sentAt, signature check) on an already-terminal SENT receipt without altering status or wiping sentAt. */
	async updateReceiptMetadata(id: bigint, messageUuid: string, receipt: {
		receiptMeta: Record<string, unknown>;
		sentAt?: Date | null;
	}, now: Date): Promise<boolean> {
		const db = await getDb();
		return db.update(mjpSubmissions)
			.set({
				receiptMeta: receipt.receiptMeta,
				...(receipt.sentAt ? { sentAt: receipt.sentAt } : {}),
				updatedAt: now,
				lastSyncedAt: now,
			})
			.where(and(eq(mjpSubmissions.id, id), eq(mjpSubmissions.messageUuid, messageUuid), awaitingReceiptDetail()))
			.returning({ id: mjpSubmissions.id }).get() !== undefined;
	},

	/**
	 * Atomically claims a `queued` submission for dispatch (`queued -> sending`)
	 * so concurrent worker ticks and direct UI actions can never double-send.
	 */
	async claimQueuedSubmission(id: bigint, now = new Date()): Promise<MjpSubmission | undefined> {
		const db = await getDb();
		return db
			.update(mjpSubmissions)
			.set({ status: "sending", dispatchToken: randomUUID(), lastError: null, updatedAt: now })
			.where(and(eq(mjpSubmissions.id, id), eq(mjpSubmissions.status, "queued"), isNull(mjpSubmissions.messageUuid)))
			.returning()
			.get();
	},

	/** Recheck standing and persist the UUID atomically. Only this claim can reach the external send. */
	async reserveSend(claim: MjpSubmission, messageUuid: string, now: Date): Promise<boolean> {
		const db = await getDb();
		return db.transaction((tx) => {
			const current = tx.select().from(mjpSubmissions).where(eq(mjpSubmissions.id, claim.id)).get();
			if (!current || current.status !== "sending" || !claim.dispatchToken || current.dispatchToken !== claim.dispatchToken || current.messageUuid) return false;
			try {
				const filing = assertCurrentFiling(tx, current);
				if (filing.sha256 !== claim.approvedFiling?.sha256) throw new FilingReviewRequired("The filing changed during upload.");
			} catch (error) {
				if (!(error instanceof OperatorActionError)) throw error;
				tx.update(mjpSubmissions).set({ status: "paused", dispatchToken: null, updatedAt: now, lastError: error.message })
					.where(eq(mjpSubmissions.id, claim.id)).run();
				return false;
			}
			tx.update(mjpSubmissions).set({ messageUuid, updatedAt: now }).where(eq(mjpSubmissions.id, claim.id)).run();
			return true;
		}, { behavior: "immediate" });
	},

	/** Losing the lease or reconciling a receipt fences every late response, including failures. */
	async settleDispatch(claim: MjpSubmission, outcome: {
		status: "sent" | "queued" | "failed" | "paused";
		remoteStatus?: string;
		sentAt?: Date;
		lastError: string | null;
	}, now: Date): Promise<boolean> {
		if (!claim.dispatchToken) return false;
		const db = await getDb();
		return db.update(mjpSubmissions).set({ ...outcome, dispatchToken: null, updatedAt: now })
			.where(and(
				eq(mjpSubmissions.id, claim.id), eq(mjpSubmissions.status, "sending"), eq(mjpSubmissions.dispatchToken, claim.dispatchToken),
				outcome.status === "queued" ? isNull(mjpSubmissions.messageUuid) : undefined,
			)).returning({ id: mjpSubmissions.id }).get() !== undefined;
	},

	/** A queued approval can be withdrawn up to the instant the worker owns it. */
	async cancelQueued(id: bigint, approvalHash: string): Promise<MjpSubmission> {
		const db = await getDb();
		return db.transaction((tx) => {
			const row = tx.select().from(mjpSubmissions).where(and(
				eq(mjpSubmissions.id, id), eq(mjpSubmissions.status, "queued"), isNull(mjpSubmissions.messageUuid),
			)).get();
			if (!row || row.approvedFiling?.sha256 !== approvalHash) {
				throw new FilingReviewRequired("The filing changed or dispatch already started. Check the latest status.");
			}
			return tx.update(mjpSubmissions).set({ status: "discarded", lastError: null, updatedAt: new Date() })
				.where(eq(mjpSubmissions.id, row.id)).returning().get();
		}, { behavior: "immediate" });
	},

	async setCaseReference(id: bigint, caseReference: string | null): Promise<MjpSubmission> {
		const db = await getDb();
		const row = db.update(mjpSubmissions).set({ caseReference, updatedAt: new Date() })
			.where(and(eq(mjpSubmissions.id, id), eq(mjpSubmissions.status, "sent"))).returning().get();
		if (!row) throw new FilingReviewRequired("Only a filed submission can be assigned a file number.");
		return row;
	},

	/** Only a failed preflight that is still needed may reclaim a place in the queue. */
	async requeueFailed(id: bigint, now: Date): Promise<MjpSubmission> {
		const db = await getDb();
		return db.transaction((tx) => {
			const row = tx.select().from(mjpSubmissions).where(eq(mjpSubmissions.id, id)).get();
			if (!row || row.status !== "failed") throw new FilingReviewRequired("Only a failed preflight may be retried.");
			if (row.messageUuid) throw new FilingReviewRequired(
				`Diese Übermittlung hat bereits eine Nachrichten-ID (${row.messageUuid}). Bitte den MJP-Postausgang prüfen.`,
			);
			assertCurrentFiling(tx, row);
			return tx.update(mjpSubmissions).set({ status: "queued", dispatchToken: null, lastError: null, updatedAt: now })
				.where(and(eq(mjpSubmissions.id, id), eq(mjpSubmissions.status, "failed"), isNull(mjpSubmissions.messageUuid)))
				.returning().get();
		}, { behavior: "immediate" });
	},
};
