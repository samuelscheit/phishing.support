import { randomUUID } from "node:crypto";

import { OperatorActionError } from "../../abuse/approval/drafted_mail";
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
import { isSiteReported } from "../routes";
import { generateCampaignMjpPdfs, mjpPdfFilename, type GeneratedMjpPdf } from "../pdf";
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
		const [outgoing, incoming, localSyncable] = await Promise.all([
			client.listOutgoingMessages(0, 50),
			client.listIncomingMessages(0, 20),
			MjpRepository.listSyncableSubmissions(),
		]);

		const remoteByUuid = new Map((outgoing.eboMessages ?? []).map((msg) => [msg.messageUuid, msg]));
		for (const sub of localSyncable) {
			if (!sub.messageUuid) continue;
			const remote = remoteByUuid.get(sub.messageUuid);
			if (!remote) continue;
			let detail: Record<string, unknown> = remote;
			try {
				detail = await client.getOutgoingMessageDetail(sub.messageUuid);
			} catch {
				// List summary is still useful if detail fetch fails transiently.
			}
			const remoteStatus = typeof detail.sentStatus === "string" ? detail.sentStatus : remote.sentStatus;
			const nextStatus = remoteStatus === "FAILED" ? "failed" : remoteStatus === "SENT" ? "sent" : sub.status;
			const receiptMeta: Record<string, unknown> = {
				...(sub.receiptMeta ?? {}),
				...(typeof detail.vhnSignatureCheck === "string" ? { vhnSignatureCheck: detail.vhnSignatureCheck } : {}),
				...(detail.ozgppCreationTime !== undefined ? { ozgppCreationTime: detail.ozgppCreationTime } : {}),
				...(detail.deliveryTimestamp !== undefined ? { deliveryTimestamp: detail.deliveryTimestamp } : {}),
				...(detail.sentTimestamp !== undefined ? { sentTimestamp: detail.sentTimestamp } : {}),
			};
			await MjpRepository.updateSubmission(
				sub.id,
				{
					status: nextStatus,
					...(remoteStatus ? { remoteStatus } : {}),
					receiptMeta,
					lastSyncedAt: now,
				},
				now,
			);
			updatedSubmissions += 1;
		}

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

export async function lookupMjpRecipient(
	safeId: string,
	deps: MjpServiceDependencies = {},
): Promise<{ safeAccount: MjpSafeAccount; hasValidCertificate: boolean }> {
	const trimmed = safeId.trim();
	if (!trimmed) throw new MjpActionError("Bitte eine SAFE-ID angeben.");
	const { client } = await requireActiveClient(deps);
	try {
		const res = await client.lookupSafeAccount(trimmed);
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
}): Promise<{ pdfs: GeneratedMjpPdf[]; subject: string; memberKeys: string[]; siteCount: number; caseTag: string }> {
	const complainant = (params.deps.complainant ?? configuredComplainant)();
	const dossier = await buildReferralDossier(params.campaignId, params.deps.dossier);
	if (!dossier.sites.length) throw new MjpActionError("Die Kampagne enthält keine Websites.");
	const { reportId } = await ensureCampaignReport(params.campaignId);
	const caseTag = abuseCaseTag(reportId);

	const previous = await MjpRepository.listSubmissionsForCampaign(params.campaignId);
	const reportedKeys = new Set(
		previous
			.filter((sub) => sub.authorityId === params.authority.id && sub.status === "sent")
			.flatMap((sub) => sub.memberKeys ?? []),
	);
	const newSites = params.kind === "supplement" ? dossier.sites.filter((s) => !isSiteReported(s, reportedKeys)) : dossier.sites;
	const firstSent = previous.find((sub) => sub.authorityId === params.authority.id && sub.kind === "complaint" && sub.sentAt);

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
		...(params.caseReference ? { caseReference: params.caseReference } : {}),
		...(params.kind === "supplement" ? { newSites: newSites.length ? newSites : dossier.sites } : {}),
		...(firstSent?.sentAt ? { complaintSentAt: firstSent.sentAt.toISOString() } : {}),
	});

	const subject =
		params.kind === "supplement"
			? `Nachtrag${params.caseReference ? ` zu Az. ${params.caseReference}` : ""} – Kampagne ${params.campaignId.toString()} (${dossier.sites.length} Websites) [${caseTag}]`
			: `Strafanzeige gegen Unbekannt – Kampagne ${params.campaignId.toString()} (${dossier.sites.length} Websites) [${caseTag}]`;

	return {
		pdfs,
		subject,
		memberKeys: dossier.sites.map((site) => site.key),
		siteCount: dossier.sites.length,
		caseTag,
	};
}

/**
 * Operator-triggered MJP filing: creates an approved `mjp_submissions` record
 * and immediately encrypts & sends it if an MJP session is active. If the
 * session is temporarily expired/disconnected and `queueIfOffline` is true,
 * leaves it in `queued` so the worker dispatches it automatically once the
 * operator refreshes their session cookies.
 */
export async function submitCampaignViaMjp(
	params: {
		campaignId: bigint;
		authorityId: string;
		readerSafeId: string;
		kind: MjpSubmissionKind;
		caseReference?: string;
		queueIfOffline?: boolean;
	},
	deps: MjpServiceDependencies = {},
): Promise<MjpSubmissionView> {
	const authority = requireAuthority(params.authorityId);
	const readerSafeId = params.readerSafeId.trim();
	if (!readerSafeId) throw new MjpActionError("Bitte zuerst die SAFE-ID des Empfängers auswählen oder prüfen.");
	const current = await resolveCurrentCampaign(params.campaignId);
	const now = (deps.now ?? (() => new Date()))();
	const session = await MjpRepository.getSessionRow();
	const online = isSessionUsable(session, now.getTime());

	if (!online && !params.queueIfOffline) {
		throw new MjpActionError("Keine aktive MJP-Sitzung verbunden. Verbinde deine MJP-Cookies oder wähle 'Einreihen'.");
	}

	// Verify complainant & campaign data right away before creating the submission.
	const built = await buildPdfsForSubmission({
		campaignId: current,
		authority,
		kind: params.kind,
		...(params.caseReference?.trim() ? { caseReference: params.caseReference.trim() } : {}),
		deps,
	});

	const created = await MjpRepository.createSubmission({
		campaignId: current,
		authorityId: authority.id,
		authorityName: authority.name,
		readerSafeId,
		kind: params.kind,
		subject: built.subject,
		status: "queued",
		caseReference: params.caseReference?.trim() || null,
		attachmentNames: built.pdfs.map((pdf) => pdf.fileName),
		memberKeys: built.memberKeys,
		siteCount: built.siteCount,
		now,
	});

	if (online) {
		await dispatchMjpSubmission(created.id, deps, built.pdfs);
	}

	return toSubmissionView((await MjpRepository.getSubmission(created.id)) ?? created);
}

/**
 * Dispatches one `queued` MJP submission end-to-end:
 * generates/uses the 3 ERVV PDFs, resolves sender & recipient certificates,
 * encrypts & uploads each attachment + `xjustiz_nachricht.xml`, constructs
 * `senderEncryption`, `readerEncryption`, and `readerEncMetadata` JWE, and
 * posts the outgoing eBO message.
 */
export async function dispatchMjpSubmission(
	submissionId: bigint,
	deps: MjpServiceDependencies = {},
	pregeneratedPdfs?: readonly GeneratedMjpPdf[],
): Promise<boolean> {
	const now = (deps.now ?? (() => new Date()))();
	const session = await MjpRepository.getSessionRow();
	if (!session || !isSessionUsable(session, now.getTime())) return false;

	const claimed = await MjpRepository.claimQueuedSubmission(submissionId, now);
	if (!claimed) return false;

	if (!claimed.readerSafeId) {
		await MjpRepository.updateSubmission(claimed.id, { status: "failed", lastError: "Fehlende Empfänger-SAFE-ID." }, now);
		return false;
	}

	const client = makeClient({ jsessionId: session.jsessionId, xsrfToken: session.xsrfToken }, deps);
	const uuid = deps.generateUuid ?? randomUUID;
	let sendAttempted = false;

	try {
		const authority = requireAuthority(claimed.authorityId);
		const complainant = (deps.complainant ?? configuredComplainant)();

		let pdfs: readonly GeneratedMjpPdf[];
		let memberKeys = claimed.memberKeys;
		let siteCount = claimed.siteCount;
		if (pregeneratedPdfs?.length) {
			pdfs = pregeneratedPdfs;
		} else {
			const built = await buildPdfsForSubmission({
				campaignId: claimed.campaignId,
				authority,
				kind: claimed.kind,
				...(claimed.caseReference ? { caseReference: claimed.caseReference } : {}),
				deps,
			});
			pdfs = built.pdfs;
			memberKeys = built.memberKeys;
			siteCount = built.siteCount;
		}

		let senderSafeId = session.userSafeId?.trim();
		if (!senderSafeId) {
			const extended = await client.getExtendedUserInfo();
			senderSafeId = extended.safeId?.trim();
		}
		if (!senderSafeId) throw new MjpActionError("Absender-SAFE-ID konnte nicht über /user/extendedInfo ermittelt werden.");

		let senderCertPem: string;
		let senderSurname = session.userDisplayName?.split(/\s+/).at(-1) || complainant.name.split(/\s+/).at(-1) || "unbekannt";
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

		const recipientLookup = await client.lookupSafeAccount(claimed.readerSafeId);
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
		await MjpRepository.updateSubmission(claimed.id, { messageUuid }, now);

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
		await MjpRepository.updateSubmission(
			claimed.id,
			{
				status: "sent",
				remoteStatus: "SENDING",
				attachmentNames: uploadedPdfs.map((a) => a.fileName),
				memberKeys,
				siteCount,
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
				await MjpRepository.updateSubmission(
					claimed.id,
					{ status: "queued", lastError: "Wartet auf erneuerte MJP-Sitzung (HTTP 401/403 vor Versand)." },
					failedAt,
				);
				return false;
			}
		}
		await MjpRepository.updateSubmission(claimed.id, { status: "failed", lastError: message }, failedAt);
		return false;
	}
}

/** Dispatches every operator-queued MJP submission sequentially while the session stays active. */
export async function dispatchQueuedMjpSubmissions(deps: MjpServiceDependencies = {}): Promise<{ sent: number; failed: number }> {
	const queued = await MjpRepository.listQueuedSubmissions();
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

/**
 * Option A manual fallback: records that the operator uploaded the 3 ERVV PDFs
 * manually through the MJP web UI so the campaign tracks the filing, its sites,
 * and its Aktenzeichen.
 */
export async function recordManualMjpSubmission(
	params: {
		campaignId: bigint;
		authorityId: string;
		readerSafeId?: string;
		kind: MjpSubmissionKind;
		caseReference?: string;
	},
	deps: MjpServiceDependencies = {},
): Promise<MjpSubmissionView> {
	const authority = requireAuthority(params.authorityId);
	const current = await resolveCurrentCampaign(params.campaignId);
	const now = (deps.now ?? (() => new Date()))();
	const dossier = await buildReferralDossier(current, deps.dossier);
	if (!dossier.sites.length) throw new MjpActionError("Die Kampagne enthält keine Websites.");
	const { reportId } = await ensureCampaignReport(current);
	const caseTag = abuseCaseTag(reportId);
	const isSupplement = params.kind === "supplement";
	const attachmentNames = [
		mjpPdfFilename("complaint", current.toString(), isSupplement),
		mjpPdfFilename("sites_indicators", current.toString()),
		mjpPdfFilename("providers_preservation", current.toString()),
	];
	const caseReference = params.caseReference?.trim() || null;
	if (caseReference && !/^[\p{L}\p{N} ./()-]{3,60}$/u.test(caseReference)) {
		throw new MjpActionError("Ein Aktenzeichen besteht aus 3 bis 60 Buchstaben, Ziffern, Leerzeichen und . / ( ) -.");
	}
	const subject = isSupplement
		? `Nachtrag${caseReference ? ` zu Az. ${caseReference}` : ""} – Kampagne ${current.toString()} (manuell über MJP) [${caseTag}]`
		: `Strafanzeige gegen Unbekannt – Kampagne ${current.toString()} (manuell über MJP) [${caseTag}]`;

	const row = await MjpRepository.createSubmission({
		campaignId: current,
		authorityId: authority.id,
		authorityName: authority.name,
		readerSafeId: params.readerSafeId?.trim() || null,
		kind: params.kind,
		subject,
		status: "sent",
		remoteStatus: "MANUAL",
		caseReference,
		attachmentNames,
		memberKeys: dossier.sites.map((site) => site.key),
		siteCount: dossier.sites.length,
		sentAt: now,
		now,
	});
	return toSubmissionView(row);
}

export async function setMjpCaseReference(submissionId: bigint, caseReference: string | null): Promise<MjpSubmissionView> {
	const existing = await MjpRepository.getSubmission(submissionId);
	if (!existing) throw new MjpActionError("MJP-Übermittlung nicht gefunden.");
	const trimmed = caseReference?.trim() || null;
	if (trimmed !== null && !/^[\p{L}\p{N} ./()-]{3,60}$/u.test(trimmed)) {
		throw new MjpActionError("Ein Aktenzeichen besteht aus 3 bis 60 Buchstaben, Ziffern, Leerzeichen und . / ( ) -.");
	}
	const updated = await MjpRepository.updateSubmission(existing.id, { caseReference: trimmed });
	return toSubmissionView(updated ?? existing);
}

export async function retryFailedMjpSubmission(submissionId: bigint, deps: MjpServiceDependencies = {}): Promise<MjpSubmissionView> {
	const existing = await MjpRepository.getSubmission(submissionId);
	if (!existing) throw new MjpActionError("MJP-Übermittlung nicht gefunden.");
	if (existing.status !== "failed") throw new MjpActionError("Nur fehlgeschlagene Übermittlungen können erneut eingereiht werden.");
	if (existing.messageUuid) {
		throw new MjpActionError(
			`Diese Übermittlung hat bereits eine Nachrichten-ID (${existing.messageUuid}). Bitte erst im MJP-Postausgang prüfen, ob sie versendet wurde, bevor eine neue Sendung erstellt wird.`,
		);
	}
	const now = (deps.now ?? (() => new Date()))();
	await MjpRepository.updateSubmission(existing.id, { status: "queued", lastError: null }, now);
	const session = await MjpRepository.getSessionRow();
	if (isSessionUsable(session, now.getTime())) {
		await dispatchMjpSubmission(existing.id, deps);
	}
	return toSubmissionView((await MjpRepository.getSubmission(existing.id)) ?? existing);
}

export function listMjpSubmissionViews(rows: readonly MjpSubmission[]): MjpSubmissionView[] {
	return rows.map(toSubmissionView);
}
