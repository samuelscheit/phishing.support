import { z } from "zod";

import { PAYMENT_ONRAMP_EVIDENCE_NAME } from "../../../payment_onramps/reporting";
import { sha256Hex } from "../../../util/hash";
import { asRecord, parseJson } from "../../../util/values";
import type { AbuseArtifact } from "../../schema";
import { normalizePublicHttpUrl } from "../../security/security";
import type { ReportInput } from "../kit/draft";
import { evidenceContract } from "../kit/evidence";
import { PREVIEW_REFERENCE } from "../kit/provider";
import { isReportReference } from "../kit/report_reference";
import { field, leadsWithReference, payloadEnvelope, storedReader } from "../kit/stored";
import { ProviderSubmissionRejectedError, type ProviderReportPreviewContext } from "../submission_contracts";
import { BANXA_PROVIDER as PROVIDER } from "./definition";

export const BANXA_EVIDENCE_CONTRACT = evidenceContract("banxa_report", PROVIDER.evidence);

const envelope = payloadEnvelope(PROVIDER, "banxa_report_v1");

const BANXA_MERCHANT_TARGET = /^banxa-merchant:([A-Za-z0-9._-]{2,80})$/;

const jsonEvidenceSchema = z.object({
	artifactId: z.string().regex(/^\d+$/),
	name: z.literal(PAYMENT_ONRAMP_EVIDENCE_NAME),
	mimeType: z.literal("application/json"),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	size: z.number().int().positive().max(PROVIDER.maximumJsonEvidenceBytes),
});

export type BanxaJsonEvidenceReference = z.infer<typeof jsonEvidenceSchema>;

const payloadSchema = z.object({
	...envelope.shape,
	target: z.object({
		normalizedTarget: z.string().regex(BANXA_MERCHANT_TARGET),
		merchantId: z.string().regex(/^[A-Za-z0-9._-]{2,80}$/),
	}).refine((target) => target.normalizedTarget === `banxa-merchant:${target.merchantId}`),
	report: z.object({
		trackingId: field.reference,
		ticketType: z.literal(PROVIDER.ticketType),
		orderReference: field.text(PROVIDER.orderReferenceMaximumLength),
		country: field.text(100),
		observedUrls: z.array(field.url(PROVIDER.urlMaximumLength)).min(1).max(PROVIDER.maximumUrls),
		descriptionText: field.text(PROVIDER.descriptionMaximumLength),
		descriptionHtml: field.text(PROVIDER.descriptionMaximumLength * 2),
	}),
	evidence: field.evidence(BANXA_EVIDENCE_CONTRACT).nullable(),
	jsonEvidence: jsonEvidenceSchema.nullable(),
}).refine((payload) => leadsWithReference(payload.report.descriptionText, payload.report.trackingId));

export type BanxaSubmissionPayload = z.infer<typeof payloadSchema>;

export type BanxaOnrampDetails = {
	pageUrl?: string;
	merchantId?: string;
	walletAddresses?: readonly string[];
	cryptoAsset?: string;
	fiatCurrency?: string;
	orderId?: string;
};

export type BanxaReportInput = ReportInput & {
	evidence?: BanxaSubmissionPayload["evidence"];
	jsonEvidence?: BanxaJsonEvidenceReference | null;
	onrampDetails?: BanxaOnrampDetails;
};

/** Parse `banxa-merchant:<merchantId>` into its canonical target and merchant ID. */
export function parseBanxaMerchantTarget(target: string): { normalizedTarget: string; merchantId: string } | undefined {
	const trimmed = target.trim();
	const match = trimmed.match(BANXA_MERCHANT_TARGET);
	if (!match?.[1]) return undefined;
	return { normalizedTarget: trimmed, merchantId: match[1] };
}

/** Select the intact `payment-onramp-evidence.json` artifact reference, when present. */
export function selectBanxaJsonEvidenceReference(
	artifacts: readonly AbuseArtifact[],
	stored?: BanxaJsonEvidenceReference | null,
): BanxaJsonEvidenceReference | null {
	if (stored) return stored;
	for (const artifact of artifacts) {
		if (
			artifact.kind !== "user_evidence_original"
			|| artifact.name !== PAYMENT_ONRAMP_EVIDENCE_NAME
			|| artifact.mimeType !== "application/json"
			|| !Buffer.isBuffer(artifact.blob)
			|| artifact.blob.byteLength === 0
			|| artifact.blob.byteLength > PROVIDER.maximumJsonEvidenceBytes
			|| artifact.size !== artifact.blob.byteLength
			|| !/^[a-f0-9]{64}$/i.test(artifact.sha256)
			|| sha256Hex(artifact.blob) !== artifact.sha256.toLowerCase()
		) {
			continue;
		}
		return {
			artifactId: artifact.id.toString(),
			name: PAYMENT_ONRAMP_EVIDENCE_NAME,
			mimeType: "application/json",
			sha256: artifact.sha256.toLowerCase(),
			size: artifact.size,
		};
	}
	return null;
}

/** Extract structured on-ramp metadata from `payment-onramp-evidence.json`, when present. */
export function extractBanxaOnrampDetails(artifacts: readonly Pick<AbuseArtifact, "name" | "mimeType" | "blob">[]): BanxaOnrampDetails | undefined {
	const artifact = artifacts.find((candidate) => candidate.name === PAYMENT_ONRAMP_EVIDENCE_NAME && candidate.mimeType === "application/json");
	if (!artifact || !Buffer.isBuffer(artifact.blob)) return undefined;
	const parsed = asRecord(parseJson(artifact.blob.toString("utf8")));
	if (!parsed) return undefined;
	const drop = asRecord(parsed.drop);
	const walletAddresses = Array.isArray(drop?.walletAddresses)
		? drop.walletAddresses.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
		: undefined;
	const orderId = typeof drop?.orderId === "string" && drop.orderId.trim() ? drop.orderId.trim() : undefined;
	return {
		...(typeof parsed.pageUrl === "string" && parsed.pageUrl.trim() ? { pageUrl: parsed.pageUrl.trim() } : {}),
		...(typeof drop?.merchantId === "string" && drop.merchantId.trim() ? { merchantId: drop.merchantId.trim() } : {}),
		...(walletAddresses && walletAddresses.length > 0 ? { walletAddresses } : {}),
		...(typeof drop?.cryptoAsset === "string" && drop.cryptoAsset.trim() ? { cryptoAsset: drop.cryptoAsset.trim() } : {}),
		...(typeof drop?.fiatCurrency === "string" && drop.fiatCurrency.trim() ? { fiatCurrency: drop.fiatCurrency.trim() } : {}),
		...(orderId ? { orderId } : {}),
	};
}

/** Deduplicate and normalize public HTTP(S) observed URLs within Banxa's bounds. */
export function banxaReportUrls(observedUrls: readonly string[]): string[] {
	const seen = new Set<string>();
	const urls: string[] = [];
	for (const raw of observedUrls) {
		const normalized = normalizePublicHttpUrl(raw);
		if (!normalized || /\s/.test(normalized) || normalized.length > PROVIDER.urlMaximumLength || seen.has(normalized)) continue;
		seen.add(normalized);
		urls.push(normalized);
		if (urls.length >= PROVIDER.maximumUrls) break;
	}
	return urls;
}

/** Extract a numeric Banxa order reference from structured evidence, URLs, or text; fallback to `N/A`. */
export function banxaOrderReference(input: Pick<BanxaReportInput, "observedUrls" | "description" | "onrampDetails">): string {
	const direct = input.onrampDetails?.orderId?.trim();
	if (direct && /^\d{4,32}$/.test(direct)) return direct.slice(0, PROVIDER.orderReferenceMaximumLength);
	for (const raw of input.observedUrls) {
		try {
			const url = new URL(raw);
			for (const param of ["orderId", "order_id", "orderReference", "order_reference", "orderNumber"]) {
				const value = url.searchParams.get(param)?.trim();
				if (value && /^\d{4,32}$/.test(value)) return value.slice(0, PROVIDER.orderReferenceMaximumLength);
			}
		} catch {
			// Ignore malformed URLs; validated separately.
		}
	}
	const fromText = input.description.match(/\border\s*(?:id|number|reference|ref|#)\s*[:#-]?\s*(\d{4,32})\b/i)?.[1];
	return fromText ? fromText.slice(0, PROVIDER.orderReferenceMaximumLength) : PROVIDER.defaultOrderReference;
}

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

/** Render plain-text paragraphs as minimal safe HTML for Freshdesk's rich-text description field. */
export function banxaDescriptionToHtml(text: string): string {
	return text
		.split(/\n{2,}/)
		.map((paragraph) => `<p>${escapeHtml(paragraph).replaceAll("\n", "<br>")}</p>`)
		.join("");
}

/** Build the factual compliance/scam ticket description within `descriptionMaximumLength`. */
export function makeBanxaDescription(
	input: Pick<BanxaReportInput, "trackingId" | "description" | "caseUrl" | "onrampDetails">,
	target: { normalizedTarget: string; merchantId: string },
	urls: readonly string[],
): string {
	const narrative = input.description.replace(/\r\n?/g, "\n").trim();
	if (!narrative) {
		throw new ProviderSubmissionRejectedError("Banxa scam report requires a non-empty description.");
	}
	const headerLines = [
		`Reference: ${input.trackingId}`,
		`Merchant / partner identifier: ${target.merchantId} (${target.normalizedTarget})`,
	];
	if (input.onrampDetails?.pageUrl && !narrative.includes(input.onrampDetails.pageUrl)) {
		headerLines.push(`Source fraudulent site: ${input.onrampDetails.pageUrl}`);
	}
	if (input.onrampDetails?.walletAddresses?.length) {
		const missingWallets = input.onrampDetails.walletAddresses.filter((wallet) => !narrative.includes(wallet));
		if (missingWallets.length > 0) {
			headerLines.push(`Destination wallet addresses: ${missingWallets.join(", ")}`);
		}
	}
	const urlBlock = `Observed Banxa URLs:\n${urls.map((url) => `- ${url}`).join("\n")}`;
	const footer = input.caseUrl ? `Case record: ${input.caseUrl}` : undefined;

	const fixedSections = [headerLines.join("\n"), urlBlock, ...(footer ? [footer] : [])];
	const fixedLength = fixedSections.join("\n\n").length + 2; // +2 for "\n\n" before narrative
	const remaining = PROVIDER.descriptionMaximumLength - fixedLength;
	if (remaining < 40) {
		throw new ProviderSubmissionRejectedError("Banxa scam report metadata exceeds the portal description limit.");
	}
	const clippedNarrative = narrative.length <= remaining ? narrative : `${narrative.slice(0, remaining - 3).trimEnd()}...`;
	const sections = [headerLines.join("\n"), clippedNarrative, urlBlock, ...(footer ? [footer] : [])];
	return sections.join("\n\n");
}

/**
 * Pure payload builder for Banxa's Freshdesk "Report a scam" portal.
 * Throws `ProviderSubmissionRejectedError` on malformed or empty inputs.
 */
export function buildBanxaPayload(input: BanxaReportInput): BanxaSubmissionPayload {
	const target = parseBanxaMerchantTarget(input.target);
	if (!target) {
		throw new ProviderSubmissionRejectedError(`Banxa portal requires a valid banxa-merchant:* target (received "${input.target}").`);
	}
	if (!isReportReference(input.trackingId)) {
		throw new ProviderSubmissionRejectedError("Banxa portal requires a valid route tracking reference.");
	}
	const observedUrls = banxaReportUrls(input.observedUrls);
	if (observedUrls.length === 0) {
		throw new ProviderSubmissionRejectedError("Banxa portal requires at least one valid public HTTP(S) observed URL.");
	}
	const descriptionText = makeBanxaDescription(input, target, observedUrls);
	const descriptionHtml = banxaDescriptionToHtml(descriptionText);
	if (descriptionHtml.length > PROVIDER.descriptionMaximumLength * 2) {
		throw new ProviderSubmissionRejectedError("Banxa portal HTML description exceeds the maximum allowed length.");
	}
	const payload: BanxaSubmissionPayload = {
		...envelope.stamp,
		target,
		report: {
			trackingId: input.trackingId,
			ticketType: PROVIDER.ticketType,
			orderReference: banxaOrderReference(input),
			country: PROVIDER.defaultCountry,
			observedUrls,
			descriptionText,
			descriptionHtml,
		},
		evidence: input.evidence ?? null,
		jsonEvidence: input.jsonEvidence ?? null,
	};
	const parsed = payloadSchema.safeParse(payload);
	if (!parsed.success) {
		throw new ProviderSubmissionRejectedError(`Banxa submission payload failed validation: ${parsed.error.issues[0]?.message ?? "invalid payload"}`);
	}
	return parsed.data;
}

/** Non-throwing wrapper for `createDraft` (returns `undefined` so `prepare` settles as `insufficient_evidence`). */
export function tryBuildBanxaPayload(input: BanxaReportInput): BanxaSubmissionPayload | undefined {
	try {
		return buildBanxaPayload(input);
	} catch (error) {
		if (error instanceof ProviderSubmissionRejectedError) return undefined;
		throw error;
	}
}

/** Read-only operator preview of the Banxa scam ticket body. */
export function banxaPreview(context: ProviderReportPreviewContext): string | undefined {
	const payload = tryBuildBanxaPayload({
		target: context.target,
		observedUrls: context.observedUrls,
		description: context.description,
		...(context.allegationCategory ? { allegationCategory: context.allegationCategory } : {}),
		legalBrandUrl: context.legalBrandUrl ?? null,
		trackingId: PREVIEW_REFERENCE,
		...(context.caseUrl ? { caseUrl: context.caseUrl } : {}),
	});
	return payload?.report.descriptionText;
}

/** Read a stored Banxa draft: only the exact shape this adapter writes, for the pinned definition. */
export const storedBanxaSubmissionPayload = storedReader(payloadSchema);
