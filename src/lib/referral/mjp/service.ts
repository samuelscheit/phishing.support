import { randomUUID } from "node:crypto";

import { OperatorActionError } from "../../abuse/approval/operator_error";
import { abuseCaseTag } from "../../abuse/mail/correlation";
import { AbuseRepository } from "../../abuse/repository";
import { ensureCampaignReport } from "../../campaign/mail";
import { CampaignRepository } from "../../campaign/repository";
import { ArtifactsEntity } from "../../db/entities/artifacts";
import type { FetchLike } from "../../http/fetch";
import { boundedErrorText } from "../../util/error_text";
import { authorityById, type Authority } from "../authorities";
import { configuredComplainant, type Complainant } from "../complainant";
import { buildReferralDossier, type DossierDependencies } from "../dossier";
import { planFiling, ReferralError, type CaseReferenceSource } from "../filing";
import { getDb } from "../../db";
import { assertCurrentFiling, readDocument, FilingReviewRequired, type PreparedDocuments } from "./documents";
import { generateCampaignMjpPdfs } from "../pdf";
import { MjpApiClient, MjpApiError, type MjpSafeAccount, type MjpSafeSearchAttributes } from "./client";
import { parseMjpCredentials, type MjpCredentials } from "./cookies";
import {
	aesEncrypt,
	buildXJustizNachrichtXml,
	encryptReaderMetadataJwe,
	generateSymmetricKey,
	importRsaOaepPublicKeyFromCertPem,
	sha256Base64,
	toBase64,
	writeEncryptedDataXml,
	type XJustizCodelistResolver,
} from "./crypto";
import { MjpRepository, toPublicSessionView, toSubmissionView, type MjpSessionPublicView, type MjpSubmissionView } from "./repository";
import type { MjpSession, MjpSubmission, MjpSubmissionKind } from "./schema";

export class MjpActionError extends OperatorActionError {
	constructor(message: string) {
		super(message);
		this.name = "MjpActionError";
	}
}

export type MjpServiceDependencies = {
	fetch?: FetchLike;
	baseUrl?: string;
	now?: () => Date;
	complainant?: () => Complainant;
	dossier?: DossierDependencies;
	loadArtifact?: (artifactId: bigint) => Promise<Uint8Array | undefined>;
	loadMail?: (reportId: bigint, artifactId: bigint) => Promise<Uint8Array | undefined>;
	resolvePartner?: XJustizCodelistResolver;
	generateUuid?: () => string;
};

function requireAuthority(authorityId: string): Authority {
	const authority = authorityById(authorityId);
	if (!authority) throw new MjpActionError(`Unbekannte Behörde: ${authorityId}.`);
	return authority;
}

function makeClient(credentials: MjpCredentials, deps: MjpServiceDependencies): MjpApiClient {
	return new MjpApiClient({
		credentials,
		baseUrl: deps.baseUrl,
		fetch: deps.fetch,
		onCookieRotated: async (updated) => {
			await MjpRepository.updateSessionTokens(updated.jsessionId, updated.xsrfToken, (deps.now ?? (() => new Date()))());
		},
	});
}

function isSessionUsable(session: MjpSession | undefined, nowMs: number): boolean {
	if (!session || session.status !== "active" || !session.jsessionId || !session.xsrfToken) return false;
	if (session.absoluteTimeout !== null && nowMs >= session.absoluteTimeout) return false;
	return true;
}

function displayNameFromBaseInfo(baseInfo: { firstName?: string; middleName?: string; lastName?: string }): string | null {
	const parts = [baseInfo.firstName, baseInfo.middleName, baseInfo.lastName].map((v) => v?.trim()).filter(Boolean);
	return parts.length ? parts.join(" ") : null;
}

function parseEpochDate(value: unknown): Date | null {
	if (typeof value === "number" && Number.isFinite(value)) return new Date(value);
	if (typeof value === "string" && value.trim()) {
		const num = Number(value);
		if (Number.isFinite(num) && num > 1_000_000_000) return new Date(num);
		const parsed = new Date(value);
		if (!Number.isNaN(parsed.getTime())) return parsed;
	}
	return null;
}

/**
 * Connects and verifies an operator MJP cookie session via `POST /session/keep-alive`,
 * `GET /user/baseInfo`, and `GET /user/extendedInfo`. Persists active session state
 * and immediately dispatches any operator-queued submissions.
 */
export async function connectMjpSession(
	input: { raw?: string; jsessionId?: string; xsrfToken?: string },
	deps: MjpServiceDependencies = {},
): Promise<{ session: MjpSessionPublicView; dispatchedCount: number }> {
	const now = (deps.now ?? (() => new Date()))();
	const credentials = parseMjpCredentials(input);
	const client = makeClient(credentials, deps);

	let keepAlive;
	try {
		keepAlive = await client.keepAlive();
	} catch (error) {
		if (error instanceof MjpApiError && error.isAuthError) {
			throw new MjpActionError("MJP-Sitzung ungültig oder abgelaufen (HTTP 401/403). Bitte frische Cookies aus Mein Justizpostfach einfügen.");
		}
		throw error;
	}

	const [baseInfo, extendedInfo] = await Promise.all([
		client.getBaseUserInfo().catch(() => ({} as { firstName?: string; middleName?: string; lastName?: string })),
		client.getExtendedUserInfo().catch(() => ({} as { safeId?: string })),
	]);

	const rotated = client.currentCredentials;
	const saved = await MjpRepository.saveSession({
		jsessionId: rotated.jsessionId,
		xsrfToken: rotated.xsrfToken,
		userDisplayName: displayNameFromBaseInfo(baseInfo),
		userSafeId: extendedInfo.safeId?.trim() || null,
		inactivityTimeout: typeof keepAlive.inactivityTimeout === "number" ? keepAlive.inactivityTimeout : null,
		absoluteTimeout: typeof keepAlive.absoluteTimeout === "number" ? keepAlive.absoluteTimeout : null,
		lastKeepAliveAt: now,
		status: "active",
		lastError: null,
		now,
	});

	// Refresh inbox/outbox counts and dispatch any operator-approved queued filings.
	await syncMjpMessages(deps).catch(() => undefined);
	const dispatched = await dispatchQueuedMjpSubmissions(deps);
	const fresh = await MjpRepository.getSessionRow();
	return {
		session: toPublicSessionView(fresh ?? saved),
		dispatchedCount: dispatched.sent,
	};
}

export async function disconnectMjpSession(deps: MjpServiceDependencies = {}): Promise<MjpSessionPublicView> {
	await MjpRepository.disconnectSession((deps.now ?? (() => new Date()))());
	return MjpRepository.getSessionPublic();
}

/**
 * Extends the active MJP session's inactivity timeout. Marks the session expired
 * if `absoluteTimeout` has elapsed or the API returns 401/403.
 */
export async function keepAliveMjpSession(deps: MjpServiceDependencies = {}): Promise<MjpSessionPublicView> {
	const now = (deps.now ?? (() => new Date()))();
	const row = await MjpRepository.getSessionRow();
	if (!row || row.status !== "active" || !row.jsessionId || !row.xsrfToken) {
		return toPublicSessionView(row);
	}
	if (row.absoluteTimeout !== null && now.getTime() >= row.absoluteTimeout) {
		await MjpRepository.markSessionExpired("Maximale Sitzungsdauer (absoluteTimeout) erreicht. Bitte neu bei BundID/MJP anmelden.", now);
		return MjpRepository.getSessionPublic();
	}
	const client = makeClient({ jsessionId: row.jsessionId, xsrfToken: row.xsrfToken }, deps);
	try {
		const res = await client.keepAlive();
		const creds = client.currentCredentials;
		await MjpRepository.updateSessionKeepAlive({
			inactivityTimeout: typeof res.inactivityTimeout === "number" ? res.inactivityTimeout : row.inactivityTimeout,
			absoluteTimeout: typeof res.absoluteTimeout === "number" ? res.absoluteTimeout : row.absoluteTimeout,
			lastKeepAliveAt: now,
			jsessionId: creds.jsessionId,
			xsrfToken: creds.xsrfToken,
		});
	} catch (error) {
		if (error instanceof MjpApiError && error.isAuthError) {
			await MjpRepository.markSessionExpired("MJP-Sitzung abgelaufen (HTTP 401/403). Bitte Cookies aktualisieren.", now);
		} else {
			console.error("MJP keep-alive failed:", error);
		}
	}
	return MjpRepository.getSessionPublic();
}

/**
 * Syncs outgoing message delivery statuses (`SENDING` / `SENT` / `FAILED`) and
 * incoming message count/unread/timestamp from MJP.
 */
export async function syncMjpMessages(deps: MjpServiceDependencies = {}): Promise<{
	session: MjpSessionPublicView;
	updatedSubmissions: number;
	incomingTotal: number;
	incomingUnread: number;
}> {
	const now = (deps.now ?? (() => new Date()))();
	const row = await MjpRepository.getSessionRow();
	if (!row || !isSessionUsable(row, now.getTime())) {
		if (row?.status === "active" && row.absoluteTimeout !== null && now.getTime() >= row.absoluteTimeout) {
			await MjpRepository.markSessionExpired("Maximale Sitzungsdauer (absoluteTimeout) erreicht.", now);
		}
		return { session: await MjpRepository.getSessionPublic(), updatedSubmissions: 0, incomingTotal: row?.incomingCount ?? 0, incomingUnread: row?.incomingUnreadCount ?? 0 };
	}

	const client = makeClient({ jsessionId: row.jsessionId, xsrfToken: row.xsrfToken }, deps);
	let updatedSubmissions = 0;
	let incomingTotal = row.incomingCount;
	let incomingUnread = row.incomingUnreadCount;

	try {
		const localSyncable = await MjpRepository.listSyncableSubmissions();
		const needsSummary = localSyncable.some((sub) => !(sub.status === "sent" && sub.remoteStatus === "SENT"));
		const outgoing = needsSummary ? await client.listOutgoingMessages(0, 50).catch((error: unknown) => {
			if (error instanceof MjpApiError && error.isAuthError) throw error;
			return undefined;
		}) : undefined;
		const remoteByUuid = new Map((outgoing?.eboMessages ?? []).map((msg) => [msg.messageUuid, msg]));
		for (const sub of localSyncable) {
			if (!sub.messageUuid) continue;
			// A send can cross the network before its response is lost. A missing row on
			// the first summary page says nothing about that UUID, so query it directly.
			const detailOnly = sub.status === "sent" && sub.remoteStatus === "SENT";
			const remote = detailOnly ? undefined : remoteByUuid.get(sub.messageUuid);
			let detailFetched = false;
			const detail = await client.getOutgoingMessageDetail(sub.messageUuid).then((res) => {
				detailFetched = true;
				return res;
			}).catch((error: unknown) => {
				if (error instanceof MjpApiError && error.isAuthError) throw error;
				return detailOnly ? undefined : remote;
			});
			if (!detail || detail.messageUuid !== sub.messageUuid) continue;
			const { receiptDetailPending: _pending, receiptDetailSynced: _synced, ...existingMeta } = sub.receiptMeta ?? {};
			if (detailOnly) {
				if (detail.sentStatus && detail.sentStatus !== "SENT") continue;
				const receiptMeta: Record<string, unknown> = {
					...existingMeta,
					...(typeof detail.vhnSignatureCheck === "string" ? { vhnSignatureCheck: detail.vhnSignatureCheck } : {}),
					...(detail.ozgppCreationTime !== undefined ? { ozgppCreationTime: detail.ozgppCreationTime } : {}),
					...(detail.deliveryTimestamp !== undefined ? { deliveryTimestamp: detail.deliveryTimestamp } : {}),
					...(detail.sentTimestamp !== undefined ? { sentTimestamp: detail.sentTimestamp } : {}),
					receiptDetailSynced: true,
				};
				const sentAt = parseEpochDate(detail.sentTimestamp) ?? sub.sentAt ?? parseEpochDate(detail.deliveryTimestamp);
				const recorded = await MjpRepository.updateReceiptMetadata(sub.id, sub.messageUuid, { receiptMeta, ...(sentAt ? { sentAt } : {}) }, now);
				if (recorded) updatedSubmissions++;
				continue;
			}
			const remoteStatus = detail.sentStatus ?? remote?.sentStatus;
			if (remoteStatus !== "FAILED" && remoteStatus !== "SENT" && remoteStatus !== "SENDING") continue;
			const nextStatus = remoteStatus === "FAILED" ? "failed" : remoteStatus === "SENT" || sub.status === "sent" ? "sent" : "sending";
			const receiptMeta: Record<string, unknown> = {
				...existingMeta,
				...(typeof detail.vhnSignatureCheck === "string" ? { vhnSignatureCheck: detail.vhnSignatureCheck } : {}),
				...(detail.ozgppCreationTime !== undefined ? { ozgppCreationTime: detail.ozgppCreationTime } : {}),
				...(detail.deliveryTimestamp !== undefined ? { deliveryTimestamp: detail.deliveryTimestamp } : {}),
				...(detail.sentTimestamp !== undefined ? { sentTimestamp: detail.sentTimestamp } : {}),
				...(remoteStatus === "SENT" ? (detailFetched ? { receiptDetailSynced: true } : { receiptDetailPending: true }) : {}),
			};
			const sentAt = remoteStatus === "SENT"
				? parseEpochDate(detail.sentTimestamp) ?? sub.sentAt ?? parseEpochDate(detail.deliveryTimestamp)
				: undefined;
			let recorded = await MjpRepository.recordReceipt(sub.id, sub.messageUuid, {
				status: nextStatus, remoteStatus, receiptMeta,
				lastError: remoteStatus === "FAILED" ? "The MJP outbox confirmed that delivery failed." : null,
				...(remoteStatus === "SENT" && sentAt ? { sentAt } : {}),
			}, now);
			if (!recorded && detailFetched && remoteStatus === "SENT") {
				recorded = await MjpRepository.updateReceiptMetadata(sub.id, sub.messageUuid, { receiptMeta, ...(sentAt ? { sentAt } : {}) }, now);
			}
			if (recorded) updatedSubmissions++;
		}

		const incoming = await client.listIncomingMessages(0, 20);
		const incomingMessages = incoming.eboMessages ?? [];
		incomingTotal = typeof incoming.total === "number" ? incoming.total : incomingMessages.length;
		incomingUnread = incomingMessages.filter((msg) => msg.read === false).length;
		const timestamps = incomingMessages
			.map((msg) => parseEpochDate(msg.ozgppCreationTime))
			.filter((d): d is Date => d !== null)
			.sort((a, b) => b.getTime() - a.getTime());
		await MjpRepository.updateIncomingSummary({
			incomingCount: incomingTotal,
			incomingUnreadCount: incomingUnread,
			latestIncomingAt: timestamps[0] ?? null,
			syncedAt: now,
		});
	} catch (error) {
		if (error instanceof MjpApiError && error.isAuthError) {
			await MjpRepository.markSessionExpired("MJP-Sitzung abgelaufen (HTTP 401/403).", now);
		} else {
			throw error;
		}
	}

	return {
		session: await MjpRepository.getSessionPublic(),
		updatedSubmissions,
		incomingTotal,
		incomingUnread,
	};
}

async function requireActiveClient(deps: MjpServiceDependencies): Promise<{ client: MjpApiClient; session: MjpSession }> {
	const now = (deps.now ?? (() => new Date()))();
	const row = await MjpRepository.getSessionRow();
	if (!row || row.status !== "active" || !row.jsessionId || !row.xsrfToken) {
		throw new MjpActionError("Keine aktive MJP-Sitzung verbunden. Bitte zuerst Cookies aus Mein Justizpostfach verbinden.");
	}
	if (row.absoluteTimeout !== null && now.getTime() >= row.absoluteTimeout) {
		await MjpRepository.markSessionExpired("Maximale Sitzungsdauer (absoluteTimeout) erreicht.", now);
		throw new MjpActionError("MJP-Sitzung ist abgelaufen (absoluteTimeout). Bitte neu anmelden und Cookies aktualisieren.");
	}
	return { client: makeClient({ jsessionId: row.jsessionId, xsrfToken: row.xsrfToken }, deps), session: row };
}

export async function searchMjpRecipients(
	query: MjpSafeSearchAttributes,
	deps: MjpServiceDependencies = {},
): Promise<{ results: MjpSafeAccount[]; listState?: string }> {
	const { client } = await requireActiveClient(deps);
	try {
		return await client.searchSafeAccounts(query, 100);
	} catch (error) {
		if (error instanceof MjpApiError && error.isAuthError) {
			await MjpRepository.markSessionExpired("MJP-Sitzung abgelaufen (HTTP 401/403).", (deps.now ?? (() => new Date()))());
			throw new MjpActionError("MJP-Sitzung ist abgelaufen (HTTP 401/403). Bitte Cookies aktualisieren.");
		}
		throw error;
	}
}

async function verifiedRecipient(client: MjpApiClient, safeId: string) {
	const recipient = await client.lookupSafeAccount(safeId);
	if (recipient.safeAccount?.safeId !== safeId) {
		throw new FilingReviewRequired("The directory returned a different recipient SAFE-ID. Review the recipient before continuing.");
	}
	return recipient;
}

export async function lookupMjpRecipient(
	safeId: string,
	deps: MjpServiceDependencies = {},
): Promise<{ safeAccount: MjpSafeAccount; hasValidCertificate: boolean }> {
	const trimmed = safeId.trim();
	if (!trimmed) throw new MjpActionError("Bitte eine SAFE-ID angeben.");
	const { client } = await requireActiveClient(deps);
	try {
		const res = await verifiedRecipient(client, trimmed);
		let hasValidCertificate = false;
		if (res.readerCertificate) {
			await importRsaOaepPublicKeyFromCertPem(res.readerCertificate);
			hasValidCertificate = true;
		}
		return { safeAccount: res.safeAccount, hasValidCertificate };
	} catch (error) {
		if (error instanceof MjpApiError && error.isAuthError) {
			await MjpRepository.markSessionExpired("MJP-Sitzung abgelaufen (HTTP 401/403).", (deps.now ?? (() => new Date()))());
			throw new MjpActionError("MJP-Sitzung ist abgelaufen (HTTP 401/403). Bitte Cookies aktualisieren.");
		}
		if (error instanceof MjpApiError && error.status === 404) {
			throw new MjpActionError(`SAFE-ID "${trimmed}" wurde im MJP-Verzeichnis nicht gefunden.`);
		}
		throw error;
	}
}

async function resolveCurrentCampaign(campaignId: bigint): Promise<bigint> {
	const current = await CampaignRepository.currentCampaignId(campaignId);
	if (current === undefined) throw new MjpActionError(`Kampagne ${campaignId.toString()} existiert nicht.`);
	return current;
}

async function buildPdfsForSubmission(params: {
	campaignId: bigint;
	authority: Authority;
	kind: MjpSubmissionKind;
	caseReference?: string;
	deps: MjpServiceDependencies;
}): Promise<PreparedDocuments> {
	const complainant = (params.deps.complainant ?? configuredComplainant)();
	const dossier = await buildReferralDossier(params.campaignId, params.deps.dossier);
	if (!dossier.sites.length) throw new MjpActionError("Die Kampagne enthält keine Websites.");
	const { reportId } = await ensureCampaignReport(params.campaignId);
	const caseTag = abuseCaseTag(reportId);

	const { newSites, selection, parentFiling, complaintSentAt, caseReference: previousReference } = planFiling(await getDb(), params.campaignId, params.authority, params.kind, dossier.sites);
	const requestedReference = params.caseReference?.trim() || null;
	const caseReference = requestedReference ?? previousReference ?? null;
	const caseReferenceSource: CaseReferenceSource | undefined = params.kind === "supplement"
		? (requestedReference && requestedReference !== (previousReference ?? null) ? "override" : "inherited")
		: undefined;

	const loadArtifact =
		params.deps.loadArtifact ??
		(async (artifactId: bigint) => {
			const artifact = await ArtifactsEntity.get(artifactId);
			return artifact ? new Uint8Array(artifact.blob) : undefined;
		});
	const loadMail =
		params.deps.loadMail ??
		(async (reportId: bigint, artifactId: bigint) => {
			const artifact = await AbuseRepository.getArtifact(reportId, artifactId);
			return artifact ? new Uint8Array(artifact.blob) : undefined;
		});

	const pdfs = await generateCampaignMjpPdfs({
		dossier,
		complainant,
		authority: params.authority,
		caseTag,
		mode: params.kind,
		loadArtifact,
		loadMail,
		...(caseReference ? { caseReference } : {}),
		...(params.kind === "supplement" ? { newSites } : {}),
		...(complaintSentAt ? { complaintSentAt } : {}),
	});

	const subject =
		params.kind === "supplement"
			? `Nachtrag${caseReference ? ` zu Az. ${caseReference}` : ""} – Kampagne ${params.campaignId.toString()} (${dossier.sites.length} Websites) [${caseTag}]`
			: `Strafanzeige gegen Unbekannt – Kampagne ${params.campaignId.toString()} (${dossier.sites.length} Websites) [${caseTag}]`;

	return {
		pdfs, reportId, subject, caseReference,
		...(caseReferenceSource ? { caseReferenceSource } : {}),
		sites: selection, parentFiling,
	};
}

type MjpFilingInput = {
	campaignId: bigint;
	authorityId: string;
	readerSafeId?: string;
	kind: MjpSubmissionKind;
	caseReference?: string;
};

/** Prepare an inert review copy. An HTTP approval must refer to the exact manifest the operator saw. */
export async function prepareMjpFiling(params: MjpFilingInput, deps: MjpServiceDependencies = {}): Promise<MjpSubmissionView> {
	const authority = requireAuthority(params.authorityId);
	const readerSafeId = params.readerSafeId?.trim() || null;
	const campaignId = await resolveCurrentCampaign(params.campaignId);
	if (campaignId !== params.campaignId) throw new MjpActionError("This campaign has merged. Review the current campaign first.");
	const caseReference = checkedReference(params.caseReference);
	const documents = await buildPdfsForSubmission({ campaignId, authority, kind: params.kind, caseReference: caseReference ?? undefined, deps });
	return toSubmissionView(await MjpRepository.savePreview({
		campaignId, authorityId: authority.id, authorityName: authority.name,
		readerSafeId, kind: params.kind, documents, now: (deps.now ?? (() => new Date()))(),
	}));
}

async function dispatchIfOnline(row: MjpSubmission, deps: MjpServiceDependencies): Promise<MjpSubmissionView> {
	if (row.status !== "queued") return toSubmissionView(row);
	await dispatchMjpSubmission(row.id, deps);
	return toSubmissionView((await MjpRepository.getSubmission(row.id)) ?? row);
}

export async function approveMjpFiling(params: {
	campaignId: bigint; id: bigint; approvalHash: string; manual: boolean;
}, deps: MjpServiceDependencies = {}): Promise<MjpSubmissionView> {
	const review = await MjpRepository.getSubmission(params.id);
	if (!review || review.campaignId !== params.campaignId || review.status !== "prepared" || review.approvedFiling?.sha256 !== params.approvalHash) {
		throw new FilingReviewRequired("This filing changed or is no longer awaiting approval. Review the current documents.");
	}
	const filing = assertCurrentFiling(await getDb(), review);
	for (const { kind } of filing.documents) await readDocument(review, kind);
	const committed = await MjpRepository.approvePrepared({ ...params, now: (deps.now ?? (() => new Date()))() });
	return dispatchIfOnline(committed, deps);
}

/** Programmatic approval of a campaign at the instant of submission. Operator HTTP requests always name a prepared review. */
export async function submitCampaignViaMjp(
	params: MjpFilingInput & { readerSafeId: string; queueIfOffline?: boolean },
	deps: MjpServiceDependencies = {},
): Promise<MjpSubmissionView> {
	if (!params.readerSafeId.trim()) throw new MjpActionError("Bitte zuerst die SAFE-ID des Empfängers auswählen oder prüfen.");
	if (!params.queueIfOffline && !isSessionUsable(await MjpRepository.getSessionRow(), (deps.now ?? (() => new Date()))().getTime())) {
		throw new MjpActionError("Keine aktive MJP-Sitzung verbunden. Verbinde deine MJP-Cookies oder wähle 'Einreihen'.");
	}
	return submitPrepared(params, false, deps);
}

/**
 * Dispatches one `queued` MJP submission end-to-end:
 * reads and verifies the 3 approved ERVV PDFs, resolves sender & recipient certificates,
 * encrypts & uploads each attachment + `xjustiz_nachricht.xml`, constructs
 * `senderEncryption`, `readerEncryption`, and `readerEncMetadata` JWE, and
 * posts the outgoing eBO message.
 */
export async function dispatchMjpSubmission(
	submissionId: bigint,
	deps: MjpServiceDependencies = {},
): Promise<boolean> {
	const now = (deps.now ?? (() => new Date()))();
	const session = await MjpRepository.getSessionRow();
	if (!session || !isSessionUsable(session, now.getTime())) return false;

	const claimed = await MjpRepository.claimQueuedSubmission(submissionId, now);
	if (!claimed) return false;

	if (!claimed.readerSafeId) {
		await MjpRepository.settleDispatch(claimed, { status: "paused", lastError: "Fehlende Empfänger-SAFE-ID." }, now);
		return false;
	}

	const client = makeClient({ jsessionId: session.jsessionId, xsrfToken: session.xsrfToken }, deps);
	const uuid = deps.generateUuid ?? randomUUID;
	let sendAttempted = false;

	try {
		const authority = requireAuthority(claimed.authorityId);
		const filing = assertCurrentFiling(await getDb(), claimed);
		const pdfs = await Promise.all(filing.documents.map((document) => readDocument(claimed, document.kind)));
		let senderSafeId = session.userSafeId?.trim();
		if (!senderSafeId) {
			const extended = await client.getExtendedUserInfo();
			senderSafeId = extended.safeId?.trim();
		}
		if (!senderSafeId) throw new MjpActionError("Absender-SAFE-ID konnte nicht über /user/extendedInfo ermittelt werden.");

		let senderCertPem: string;
		let senderSurname = session.userDisplayName?.split(/\s+/).at(-1) || "unbekannt";
		try {
			const senderLookup = await client.lookupSafeAccount(senderSafeId);
			senderCertPem = senderLookup.readerCertificate;
			if (senderLookup.safeAccount?.surname) senderSurname = senderLookup.safeAccount.surname;
		} catch (lookupError) {
			if (lookupError instanceof MjpApiError && (lookupError.status === 404 || lookupError.status === 403)) {
				const own = await client.selfLookupMyCertificate();
				senderCertPem = own.readerCertificate;
				if (own.safeAccount?.surname) senderSurname = own.safeAccount.surname;
			} else {
				throw lookupError;
			}
		}

		const recipientLookup = await verifiedRecipient(client, claimed.readerSafeId);
		const [senderPublicKey, recipientPublicKey] = await Promise.all([
			importRsaOaepPublicKeyFromCertPem(senderCertPem),
			importRsaOaepPublicKeyFromCertPem(recipientLookup.readerCertificate),
		]);

		const symmetricKey = await generateSymmetricKey();
		const messageUuid = uuid();

		// 1. Encrypt & upload the 3 individual ERVV PDFs (never zipped).
		const uploadedPdfs: Array<{ uuid: string; fileName: string; order: number }> = [];
		for (const [index, pdf] of pdfs.entries()) {
			const attachmentUuid = uuid();
			const hashValue = await sha256Base64(pdf.bytes);
			const encrypted = await aesEncrypt(pdf.bytes, symmetricKey);
			await client.uploadOutgoingAttachment({
				attachmentUuid,
				fileName: pdf.fileName,
				hashAlgorithm: "SHA256",
				hashValue,
				encryptedFileData: encrypted.combined,
			});
			uploadedPdfs.push({ uuid: attachmentUuid, fileName: pdf.fileName, order: index + 1 });
		}

		// 2. Build, encrypt & upload `xjustiz_nachricht.xml`.
		const xjustizXml = await buildXJustizNachrichtXml({
			messageUuid,
			senderSurname,
			recipientName: recipientLookup.safeAccount.surname || recipientLookup.safeAccount.organization || authority.name,
			recipientExternalId: recipientLookup.safeAccount.externalId,
			aktenzeichenVerfahren: claimed.caseReference?.trim() || "neu",
			aktenzeichenAbs: `PS-${claimed.campaignId.toString()}`.slice(0, 25),
			attachments: uploadedPdfs,
			createdAt: now,
			resolvePartner: deps.resolvePartner,
		});
		const xjustizBytes = new TextEncoder().encode(xjustizXml);
		const xjustizUuid = uuid();
		const xjustizHash = await sha256Base64(xjustizBytes);
		const xjustizEncrypted = await aesEncrypt(xjustizBytes, symmetricKey);
		await client.uploadOutgoingAttachment({
			attachmentUuid: xjustizUuid,
			fileName: "xjustiz_nachricht.xml",
			hashAlgorithm: "SHA256",
			hashValue: xjustizHash,
			encryptedFileData: xjustizEncrypted.combined,
		});

		// 3. Build senderEncryption, readerEncryption, and readerEncMetadata (encrypted for sender!).
		const allAttachmentNames = ["xjustiz_nachricht.xml", ...uploadedPdfs.map((a) => a.fileName)];
		const [senderEncXml, readerEncXml, readerMetadataJwe] = await Promise.all([
			writeEncryptedDataXml({
				attachments: allAttachmentNames,
				x509CertificatePem: senderCertPem,
				x509CertificatePublicKey: senderPublicKey,
				symmetricKey,
			}),
			writeEncryptedDataXml({
				attachments: allAttachmentNames,
				x509CertificatePem: recipientLookup.readerCertificate,
				x509CertificatePublicKey: recipientPublicKey,
				symmetricKey,
			}),
			encryptReaderMetadataJwe(recipientLookup.safeAccount, senderPublicKey),
		]);

		// Persist messageUuid before the final send boundary so retries never double-send blindly.
		if (!await MjpRepository.reserveSend(claimed, messageUuid, (deps.now ?? (() => new Date()))())) return false;

		sendAttempted = true;
		await client.sendOutgoingMessage({
			messageUuid,
			readerSafeId: claimed.readerSafeId,
			attachments: [xjustizUuid, ...uploadedPdfs.map((a) => a.uuid)],
			senderEncryption: toBase64(new TextEncoder().encode(senderEncXml)),
			readerEncryption: toBase64(new TextEncoder().encode(readerEncXml)),
			readerEncMetadata: toBase64(new TextEncoder().encode(readerMetadataJwe)),
		});

		const finishedAt = (deps.now ?? (() => new Date()))();
		await MjpRepository.settleDispatch(
			claimed,
			{
				status: "sent",
				remoteStatus: "SENDING",
				sentAt: finishedAt,
				lastError: null,
			},
			finishedAt,
		);
		return true;
	} catch (error) {
		const failedAt = (deps.now ?? (() => new Date()))();
		const message = boundedErrorText(error);
		if (error instanceof MjpApiError && error.isAuthError) {
			await MjpRepository.markSessionExpired("MJP-Sitzung während des Versands abgelaufen (HTTP 401/403).", failedAt);
			if (!sendAttempted) {
				await MjpRepository.settleDispatch(
					claimed,
					{ status: "queued", lastError: "Wartet auf erneuerte MJP-Sitzung (HTTP 401/403 vor Versand)." },
					failedAt,
				);
				return false;
			}
		}
		await MjpRepository.settleDispatch(claimed, { status: error instanceof FilingReviewRequired || error instanceof ReferralError ? "paused" : "failed", lastError: message }, failedAt);
		return false;
	}
}

/** Dispatches every operator-queued MJP submission sequentially while the session stays active. */
export async function dispatchQueuedMjpSubmissions(deps: MjpServiceDependencies = {}): Promise<{ sent: number; failed: number }> {
	const queued = await MjpRepository.listQueuedSubmissions((deps.now ?? (() => new Date()))());
	let sent = 0;
	let failed = 0;
	for (const sub of queued) {
		const session = await MjpRepository.getSessionRow();
		if (!isSessionUsable(session, (deps.now ?? (() => new Date()))().getTime())) break;
		const ok = await dispatchMjpSubmission(sub.id, deps);
		if (ok) sent += 1;
		else failed += 1;
	}
	return { sent, failed };
}

function checkedReference(value?: string | null) {
	const reference = value?.trim() || null;
	if (reference && !/^[\p{L}\p{N} ./()-]{3,60}$/u.test(reference)) {
		throw new MjpActionError("Ein Aktenzeichen besteht aus 3 bis 60 Buchstaben, Ziffern, Leerzeichen und . / ( ) -.");
	}
	return reference;
}

async function submitPrepared(params: MjpFilingInput, manual: boolean, deps: MjpServiceDependencies) {
	const preview = await prepareMjpFiling(params, deps);
	return approveMjpFiling({
		campaignId: params.campaignId,
		id: BigInt(preview.id),
		approvalHash: preview.approvalHash!,
		manual,
	}, deps);
}

/** Record manual submission of this generated bundle. The operator UI always approves its existing review. */
export async function recordManualMjpSubmission(params: MjpFilingInput, deps: MjpServiceDependencies = {}): Promise<MjpSubmissionView> {
	return submitPrepared(params, true, deps);
}

export async function setMjpCaseReference(submissionId: bigint, caseReference: string | null): Promise<MjpSubmissionView> {
	return toSubmissionView(await MjpRepository.setCaseReference(submissionId, checkedReference(caseReference)));
}

export async function retryFailedMjpSubmission(submissionId: bigint, deps: MjpServiceDependencies = {}): Promise<MjpSubmissionView> {
	const row = await MjpRepository.requeueFailed(submissionId, (deps.now ?? (() => new Date()))());
	return dispatchIfOnline(row, deps);
}
