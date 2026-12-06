import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";

import { getDb } from "../../db";
import { generateId } from "../../db/ids";
import { mjpSessions, mjpSubmissions, type MjpSession, type MjpSessionStatus, type MjpSubmission, type MjpSubmissionKind, type MjpSubmissionStatus } from "./schema";

const SESSION_ROW_ID = 1;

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
		attachmentNames: row.attachmentNames ?? [],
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

	async createSubmission(params: {
		campaignId: bigint;
		authorityId: string;
		authorityName: string;
		readerSafeId: string | null;
		kind: MjpSubmissionKind;
		subject: string;
		status: MjpSubmissionStatus;
		remoteStatus?: string | null;
		caseReference?: string | null;
		attachmentNames: string[];
		memberKeys: string[];
		siteCount: number;
		messageUuid?: string | null;
		sentAt?: Date | null;
		now?: Date;
	}): Promise<MjpSubmission> {
		const db = await getDb();
		const now = params.now ?? new Date();
		const id = generateId();
		await db.insert(mjpSubmissions).values({
			id,
			campaignId: params.campaignId,
			authorityId: params.authorityId,
			authorityName: params.authorityName,
			readerSafeId: params.readerSafeId,
			kind: params.kind,
			subject: params.subject,
			messageUuid: params.messageUuid ?? null,
			status: params.status,
			remoteStatus: params.remoteStatus ?? null,
			caseReference: params.caseReference ?? null,
			attachmentNames: params.attachmentNames,
			memberKeys: params.memberKeys,
			siteCount: params.siteCount,
			sentAt: params.sentAt ?? null,
			createdAt: now,
			updatedAt: now,
		});
		return (await this.getSubmission(id))!;
	},

	async getSubmission(id: bigint): Promise<MjpSubmission | undefined> {
		const db = await getDb();
		return db.select().from(mjpSubmissions).where(eq(mjpSubmissions.id, id)).get();
	},

	async listSubmissionsForCampaign(campaignId: bigint): Promise<MjpSubmission[]> {
		const db = await getDb();
		return db
			.select()
			.from(mjpSubmissions)
			.where(eq(mjpSubmissions.campaignId, campaignId))
			.orderBy(desc(mjpSubmissions.createdAt), desc(mjpSubmissions.id))
			.all();
	},

	async listSubmissionsForCampaigns(campaignIds: readonly bigint[]): Promise<Map<bigint, MjpSubmission[]>> {
		if (!campaignIds.length) return new Map();
		const db = await getDb();
		const rows = db
			.select()
			.from(mjpSubmissions)
			.where(inArray(mjpSubmissions.campaignId, [...campaignIds]))
			.orderBy(desc(mjpSubmissions.createdAt), desc(mjpSubmissions.id))
			.all();
		const byCampaign = new Map<bigint, MjpSubmission[]>();
		for (const row of rows) {
			byCampaign.set(row.campaignId, [...(byCampaign.get(row.campaignId) ?? []), row]);
		}
		return byCampaign;
	},

	async listQueuedSubmissions(): Promise<MjpSubmission[]> {
		const db = await getDb();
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
			.where(and(isNotNull(mjpSubmissions.messageUuid), inArray(mjpSubmissions.status, ["sending", "sent"])))
			.orderBy(desc(mjpSubmissions.createdAt))
			.all();
	},

	/**
	 * Atomically claims a `queued` submission for dispatch (`queued -> sending`)
	 * so concurrent worker ticks and direct UI actions can never double-send.
	 */
	async claimQueuedSubmission(id: bigint, now = new Date()): Promise<MjpSubmission | undefined> {
		const db = await getDb();
		return db
			.update(mjpSubmissions)
			.set({ status: "sending", lastError: null, updatedAt: now })
			.where(and(eq(mjpSubmissions.id, id), eq(mjpSubmissions.status, "queued")))
			.returning()
			.get();
	},

	async updateSubmission(
		id: bigint,
		patch: Partial<{
			messageUuid: string | null;
			status: MjpSubmissionStatus;
			remoteStatus: string | null;
			caseReference: string | null;
			attachmentNames: string[];
			memberKeys: string[];
			siteCount: number;
			receiptMeta: Record<string, unknown> | null;
			sentAt: Date | null;
			lastSyncedAt: Date | null;
			lastError: string | null;
		}>,
		now = new Date(),
	): Promise<MjpSubmission | undefined> {
		const db = await getDb();
		await db
			.update(mjpSubmissions)
			.set({ ...patch, updatedAt: now })
			.where(eq(mjpSubmissions.id, id));
		return this.getSubmission(id);
	},
};
