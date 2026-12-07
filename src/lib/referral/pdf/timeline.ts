import { registrableDomain } from "../../abuse/security/security";
import { thirdPartyServiceOf } from "../../network/third_party_services";
import { countryName } from "../countries";
import type { Dossier, DossierIndicator, DossierMail, DossierSite } from "../dossier";
import { isNonRecordHolderProvider, nodeHolder, type InfrastructureNode } from "../infrastructure";
import { providerLead } from "../provider_leads";
import { germanDate } from "../render";
import { channelLabel, reportStatusBucket, reportStatusLabel, truncateText } from "./types";

export type TimelineEntryDirection = "outbound" | "inbound";

export type ProviderTimelineEntry = {
	occurredAt: string;
	sortMs: number;
	direction: TimelineEntryDirection;
	provider: string;
	canonicalKey: string;
	channel: string;
	party: string;
	status: string;
	statusBucket: "confirmed" | "submitted" | "pending" | "failed" | "reply";
	ticketId?: string;
	siteHost: string;
	subject: string;
	excerpt?: string;
	highlight?: "origin_disclosure" | "takedown_confirmed" | "preservation_ack" | "rejected";
};

export type CampaignMilestone = {
	at: string;
	sortMs: number;
	kind: "discovery" | "evidence" | "report" | "reply" | "filing";
	label: string;
	detail: string;
};

export type ReportingStats = {
	totalReports: number;
	uniqueProviders: number;
	confirmed: number;
	submitted: number;
	pending: number;
	failed: number;
	inboundReplies: number;
	outboundMails: number;
	originDisclosures: number;
	takedownConfirmations: number;
};

export type ProviderSummaryRow = {
	provider: string;
	contacts: string[];
	channels: string[];
	siteCount: number;
	reportCount: number;
	replyCount: number;
	tickets: string[];
	latestStatus: string;
	latestBucket: "confirmed" | "submitted" | "pending" | "failed";
	hasOriginDisclosure: boolean;
};

export type OriginDisclosureLink = {
	proxyName: string;
	originName: string;
	originResources: string[];
	originCountry?: string;
	domains: string[];
	method: "disclosed" | "discovered";
	observedAt?: string;
	sentenceDe: string;
};

function parseMs(iso: string | undefined): number {
	if (!iso) return Number.MAX_SAFE_INTEGER;
	const ms = Date.parse(iso);
	return Number.isNaN(ms) ? Number.MAX_SAFE_INTEGER : ms;
}

function mailDomainOf(contact: string | undefined): string | undefined {
	if (!contact || !contact.includes("@")) return undefined;
	const raw = contact.slice(contact.lastIndexOf("@") + 1).trim().toLowerCase();
	return registrableDomain(raw) ?? raw;
}

/**
 * Normalizes provider names across multiple routes/channels for the same legal entity
 * (e.g. "DIGITALOCEAN-ASN - DigitalOcean, LLC, US" and "DigitalOcean" -> "digitalocean, llc").
 */
export function canonicalProviderInfo(provider: string, contact?: string): { key: string; displayName: string } {
	const domain = mailDomainOf(contact);
	const lead = providerLead(provider, domain);
	if (lead) {
		return {
			key: lead.holder.en.toLowerCase(),
			displayName: lead.holder.de,
		};
	}
	if (domain && !["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "yahoo.com"].includes(domain)) {
		return {
			key: `domain:${domain}`,
			displayName: provider.trim(),
		};
	}
	return {
		key: provider.trim().toLowerCase(),
		displayName: provider.trim(),
	};
}

function isFalsePositiveTarget(target: string | undefined): boolean {
	if (!target) return false;
	return Boolean(thirdPartyServiceOf(target));
}

function routeStatusRank(status: string): number {
	switch (status) {
		case "takedown_confirmed":
		case "resolved":
			return 6;
		case "acknowledged":
			return 5;
		case "submitted":
		case "sent":
		case "unknown_external_state":
			return 4;
		case "awaiting_provider_reply":
			return 3;
		case "provider_rejected":
			return 2;
		case "delivery_failed":
		case "failed":
			return 1;
		default:
			// needs_human, pending, queued, running, verified, no_route
			return 0;
	}
}

/**
 * Filters out blocklists/threat-intel/CERTs/false-positive third-party targets,
 * drops unsubmitted internal-only queues (`needs_human` / `no_route` without timestamp/ticket),
 * and deduplicates per `(site, canonicalProvider)` preferring active/submitted/confirmed routes.
 */
export function filterAndDeduplicateSiteReports(site: DossierSite): DossierSite["reports"] {
	const bestByProvider = new Map<string, DossierSite["reports"][number]>();

	for (const report of site.reports) {
		if (isNonRecordHolderProvider({ providerDisplayName: report.provider, verifiedEmail: report.contact ?? null })) {
			continue;
		}
		if (isFalsePositiveTarget(report.target)) {
			continue;
		}
		// Omit internal-only unsubmitted attempts that never reached a provider.
		if ((report.status === "needs_human" || report.status === "no_route") && !report.reportedAt && !report.confirmationId) {
			continue;
		}

		const { key, displayName } = canonicalProviderInfo(report.provider, report.contact);
		const normalized: DossierSite["reports"][number] = {
			...report,
			provider: displayName,
		};
		const prev = bestByProvider.get(key);
		if (!prev) {
			bestByProvider.set(key, normalized);
			continue;
		}

		const prevRank = routeStatusRank(prev.status);
		const nextRank = routeStatusRank(normalized.status);
		if (
			nextRank > prevRank ||
			(nextRank === prevRank && Boolean(normalized.confirmationId) && !prev.confirmationId) ||
			(nextRank === prevRank && Boolean(normalized.reportedAt) && !prev.reportedAt)
		) {
			bestByProvider.set(key, normalized);
		}
	}

	return [...bestByProvider.values()];
}

/** Filters correspondence for criminal complaints: removes blocklists, threat-intel feeds, and internal bounces. */
export function filterSiteCorrespondence(site: DossierSite): DossierMail[] {
	return site.correspondence.filter((mail) => {
		if (
			isNonRecordHolderProvider({
				providerDisplayName: mail.provider,
				verifiedEmail: mail.direction === "inbound" ? (mail.from ?? null) : (mail.to[0] ?? null),
			})
		) {
			return false;
		}
		// Skip internal automated bounce-to-noreply loops that add zero evidentiary value.
		if (mail.direction === "inbound" && mail.to.some((addr) => /^bounces@/i.test(addr)) && /\+noreply@/i.test(mail.from ?? "")) {
			return false;
		}
		return true;
	});
}

/** Filters infrastructure nodes defensively against blocklists and third-party payment/analytics false positives. */
export function filterRelevantInfrastructure(nodes: readonly InfrastructureNode[]): InfrastructureNode[] {
	return nodes.filter((node) => {
		if (isNonRecordHolderProvider({ providerDisplayName: node.name, verifiedEmail: node.contacts[0] ?? null })) {
			return false;
		}
		if (node.role === "operator_server" && thirdPartyServiceOf(node.name)) {
			return false;
		}
		return true;
	});
}

/** Filters indicators defensively against curated third-party payment/analytics false positives. */
export function filterRelevantIndicators(indicators: readonly DossierIndicator[]): DossierIndicator[] {
	return indicators.filter((ind) => {
		if (ind.kind === "operator_server" && ind.value.startsWith("host:") && thirdPartyServiceOf(ind.value.slice("host:".length))) {
			return false;
		}
		return true;
	});
}

function detectMailHighlight(subject: string | undefined, body: string | undefined): ProviderTimelineEntry["highlight"] {
	const haystack = `${subject ?? ""}\n${body ?? ""}`.toLowerCase();
	if (/origin|disclos|hosting provider|backend server|referred your report|weitergeleitet|upstream|hosting-anbieter/.test(haystack)) {
		return "origin_disclosure";
	}
	if (/suspend|taken down|removed|disabled|terminated|gesperrt|abgeschaltet|deaktiviert|gelöscht|offline|blocked|report status:\s*accepted/.test(haystack)) {
		return "takedown_confirmed";
	}
	if (/preserv|retained|aufbewahr|gesichert|hold/.test(haystack)) {
		return "preservation_ack";
	}
	if (/cannot take action|unable to|reject|declined|abgelehnt|no violation|insufficient|report status:\s*denied/.test(haystack)) {
		return "rejected";
	}
	return undefined;
}

/** Translates cryptic automated English status subjects into clear German for prosecutors. */
function localizeMailSubject(subject: string | undefined, direction: "inbound" | "outbound", provider: string): string {
	if (!subject?.trim()) {
		return direction === "inbound" ? `Antwort von ${provider}` : `Missbrauchsmeldung an ${provider}`;
	}
	const s = subject.trim();
	const lower = s.toLowerCase();
	if (lower === "report status: submitted") return "Statusmeldung: Missbrauchsmeldung eingegangen";
	if (lower === "report status: accepted") return "Statusmeldung: Missbrauchsmeldung angenommen";
	if (lower === "report status: denied") return "Statusmeldung: Missbrauchsmeldung abgelehnt";
	const cfResp = s.match(/^\[([a-f0-9]{8,24})\]:\s*Response to your .*report$/i);
	if (cfResp) return `Antwort auf Missbrauchsmeldung [${cfResp[1]}]`;
	const cfConf = s.match(/^([a-f0-9]{8,24}):\s*Abuse Report Confirmation$/i);
	if (cfConf) return `Eingangsbestätigung Missbrauchsmeldung [${cfConf[1]}]`;
	if (/^New Phishing Form Submission/i.test(s)) {
		const ref = s.match(/\[\s*ref:([^\]]+)\s*\]/i);
		return ref ? `Eingangsbestätigung Formularmeldung [${ref[1].trim()}]` : "Eingangsbestätigung Formularmeldung";
	}
	return s;
}

/** Extracts clean plain-text body snippet from a raw RFC-822 .eml message when `mail.text` is absent. */
export function extractPlainTextFromEml(rawBytes: Uint8Array): string | undefined {
	const raw = Buffer.from(rawBytes).toString("utf8");
	const splitIdx = raw.search(/\r?\n\r?\n/);
	if (splitIdx === -1) return undefined;
	let body = raw.slice(splitIdx).trim();

	const plainMatch = body.match(/content-type:\s*text\/plain[^\n]*\r?\n(?:[^\n]*\r?\n)*?\r?\n([\s\S]*?)(?:\r?\n--[A-Za-z0-9'()+_,-./:=? ]+|$)/i);
	if (plainMatch?.[1]) {
		body = plainMatch[1];
	}

	body = body
		.replace(/=\r?\n/g, "")
		.replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => {
			const code = Number.parseInt(hex, 16);
			return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : " ";
		});

	if (/<html|<body|<div|<p>/i.test(body)) {
		body = body
			.replace(/<style[\s\S]*?<\/style>/gi, " ")
			.replace(/<script[\s\S]*?<\/script>/gi, " ")
			.replace(/<[^>]+>/g, " ");
	}

	const cleanedLines: string[] = [];
	for (const line of body.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed === "--" || /^on .+ wrote:$/i.test(trimmed) || /^am .+ schrieb /i.test(trimmed)) break;
		if (trimmed.startsWith(">")) continue;
		if (trimmed) cleanedLines.push(trimmed);
		if (cleanedLines.join(" ").length > 360) break;
	}
	const result = cleanedLines.join(" ").replace(/\s+/g, " ").trim();
	return result || undefined;
}

async function resolveMailExcerpt(
	mail: DossierMail,
	loadMail?: (reportId: bigint, artifactId: bigint) => Promise<Uint8Array | undefined>,
): Promise<string | undefined> {
	if (mail.text?.trim()) {
		const cleanedLines = mail.text
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => l && !l.startsWith(">") && !/^on .+ wrote:$/i.test(l) && !/^am .+ schrieb /i.test(l));
		const joined = cleanedLines.join(" ").replace(/\s+/g, " ").trim();
		if (joined) return truncateText(joined, 300);
	}
	if (mail.raw && loadMail) {
		try {
			const bytes = await loadMail(BigInt(mail.reportId), BigInt(mail.raw.artifactId));
			if (bytes) {
				const extracted = extractPlainTextFromEml(bytes);
				if (extracted) return truncateText(extracted, 300);
			}
		} catch {
			// Ignore unreadable raw artifact in PDF excerpt extraction.
		}
	}
	return undefined;
}

/**
 * Builds a unified chronological timeline of every relevant outbound provider report and
 * every exchanged correspondence message (excluding blocklists, threat-intel feeds, and
 * superseded internal routes).
 */
export async function buildProviderTimeline(
	dossier: Dossier,
	loadMail?: (reportId: bigint, artifactId: bigint) => Promise<Uint8Array | undefined>,
): Promise<ProviderTimelineEntry[]> {
	const entries: ProviderTimelineEntry[] = [];

	for (const site of dossier.sites) {
		const reports = filterAndDeduplicateSiteReports(site);
		const correspondence = filterSiteCorrespondence(site);
		const matchedOutboundMailIndexes = new Set<number>();

		for (const report of reports) {
			const { key: canonicalKey, displayName } = canonicalProviderInfo(report.provider, report.contact);
			const reportMs = parseMs(report.reportedAt);
			let matchedMail: DossierMail | undefined;
			let matchedMailIdx = -1;
			if (report.reportedAt) {
				for (const [idx, mail] of correspondence.entries()) {
					if (matchedOutboundMailIndexes.has(idx)) continue;
					if (mail.direction !== "outbound") continue;
					const mailCanon = canonicalProviderInfo(mail.provider, mail.to[0]);
					const sameProvider =
						mailCanon.key === canonicalKey ||
						(report.contact && mail.to.some((addr) => addr.toLowerCase() === report.contact!.toLowerCase()));
					if (!sameProvider) continue;
					const diffMs = Math.abs(parseMs(mail.occurredAt) - reportMs);
					if (diffMs <= 15 * 60_000) {
						matchedMail = mail;
						matchedMailIdx = idx;
						break;
					}
				}
			}
			if (matchedMailIdx >= 0) matchedOutboundMailIndexes.add(matchedMailIdx);

			const excerpt = matchedMail ? await resolveMailExcerpt(matchedMail, loadMail) : undefined;
			const occurredAt = report.reportedAt ?? matchedMail?.occurredAt ?? site.firstSeenAt;
			const bucket = reportStatusBucket(report.status);
			entries.push({
				occurredAt,
				sortMs: parseMs(occurredAt),
				direction: "outbound",
				provider: displayName,
				canonicalKey,
				channel: channelLabel(report.channel),
				party: report.contact ?? (matchedMail?.to.join(", ") || (report.channel === "form" ? "Anbieter-Webformular" : report.target || "–")),
				status: reportStatusLabel(report.status),
				statusBucket: bucket,
				...(report.confirmationId ? { ticketId: report.confirmationId } : {}),
				siteHost: site.host,
				subject: matchedMail?.subject
					? localizeMailSubject(matchedMail.subject, "outbound", displayName)
					: `Missbrauchsmeldung zu ${site.host}${report.target && report.target !== site.host ? ` (${report.target})` : ""}`,
				...(excerpt ? { excerpt } : {}),
			});
		}

		for (const [idx, mail] of correspondence.entries()) {
			if (matchedOutboundMailIndexes.has(idx)) continue;
			const { key: canonicalKey, displayName } = canonicalProviderInfo(
				mail.provider,
				mail.direction === "inbound" ? mail.from : mail.to[0],
			);
			const excerpt = await resolveMailExcerpt(mail, loadMail);
			const highlight = mail.direction === "inbound" ? detectMailHighlight(mail.subject, excerpt) : undefined;
			const ticketMatch =
				mail.subject?.match(/(?:ticket|case|ref|vorgang|id)[#:\s-]*([A-Z0-9-]{4,24})/i) ??
				mail.subject?.match(/\[([A-Z]{2,5}-\d{4}-\d{3,10}|[A-Z]{2,5}-\d{4,10}|[a-f0-9]{12,20})\]/i);
			entries.push({
				occurredAt: mail.occurredAt,
				sortMs: parseMs(mail.occurredAt),
				direction: mail.direction,
				provider: displayName,
				canonicalKey,
				channel: "E-Mail",
				party: mail.direction === "inbound" ? (mail.from ?? displayName) : (mail.to.join(", ") || displayName),
				status: mail.direction === "inbound" ? "Antwort erhalten" : "E-Mail gesendet",
				statusBucket: mail.direction === "inbound" ? "reply" : "submitted",
				...(ticketMatch?.[1] ? { ticketId: ticketMatch[1] } : {}),
				siteHost: site.host,
				subject: localizeMailSubject(mail.subject, mail.direction, displayName),
				...(excerpt ? { excerpt } : {}),
				...(highlight ? { highlight } : {}),
			});
		}
	}

	return entries.sort((a, b) => a.sortMs - b.sortMs || (a.direction === "outbound" ? -1 : 1));
}

export function computeReportingStats(dossier: Dossier, timeline: readonly ProviderTimelineEntry[]): ReportingStats {
	const providers = new Set<string>();
	const confirmedSiteProviders = new Set(
		timeline
			.filter((e) => e.direction === "inbound" && e.highlight === "takedown_confirmed")
			.map((e) => `${e.siteHost.toLowerCase()}|${e.canonicalKey}`),
	);
	let confirmed = 0;
	let submitted = 0;
	let pending = 0;
	let failed = 0;
	let totalReports = 0;
	let outboundMails = 0;

	for (const site of dossier.sites) {
		const reports = filterAndDeduplicateSiteReports(site);
		for (const report of reports) {
			totalReports += 1;
			const canon = canonicalProviderInfo(report.provider, report.contact).key;
			providers.add(canon);
			const bucket = confirmedSiteProviders.has(`${site.host.toLowerCase()}|${canon}`)
				? "confirmed"
				: reportStatusBucket(report.status);
			if (bucket === "confirmed") confirmed += 1;
			else if (bucket === "submitted") submitted += 1;
			else if (bucket === "pending") pending += 1;
			else failed += 1;
		}
		const mails = filterSiteCorrespondence(site);
		for (const mail of mails) {
			providers.add(canonicalProviderInfo(mail.provider, mail.direction === "inbound" ? mail.from : mail.to[0]).key);
			if (mail.direction === "outbound") outboundMails += 1;
		}
	}

	const inboundReplies = timeline.filter((e) => e.direction === "inbound").length;
	const originDisclosures = Math.max(
		timeline.filter((e) => e.highlight === "origin_disclosure").length,
		extractOriginDisclosures(dossier, timeline).length,
	);
	const takedownConfirmations = timeline.filter((e) => e.highlight === "takedown_confirmed").length;

	return {
		totalReports,
		uniqueProviders: providers.size,
		confirmed,
		submitted,
		pending,
		failed,
		inboundReplies,
		outboundMails,
		originDisclosures,
		takedownConfirmations,
	};
}

export function summarizeByProvider(dossier: Dossier, timeline: readonly ProviderTimelineEntry[]): ProviderSummaryRow[] {
	const map = new Map<
		string,
		{
			provider: string;
			contacts: Set<string>;
			channels: Set<string>;
			sites: Set<string>;
			reportCount: number;
			replyCount: number;
			tickets: Set<string>;
			latestStatus: string;
			latestBucket: "confirmed" | "submitted" | "pending" | "failed";
			hasOriginDisclosure: boolean;
		}
	>();

	const bucketRank = { confirmed: 3, submitted: 2, pending: 1, failed: 0 } as const;

	for (const site of dossier.sites) {
		for (const report of filterAndDeduplicateSiteReports(site)) {
			const { key, displayName } = canonicalProviderInfo(report.provider, report.contact);
			const existing = map.get(key) ?? {
				provider: displayName,
				contacts: new Set<string>(),
				channels: new Set<string>(),
				sites: new Set<string>(),
				reportCount: 0,
				replyCount: 0,
				tickets: new Set<string>(),
				latestStatus: reportStatusLabel(report.status),
				latestBucket: reportStatusBucket(report.status),
				hasOriginDisclosure: false,
			};
			if (report.contact) existing.contacts.add(report.contact);
			existing.channels.add(channelLabel(report.channel));
			existing.sites.add(site.host);
			existing.reportCount += 1;
			if (report.confirmationId) existing.tickets.add(report.confirmationId);
			const nextBucket = reportStatusBucket(report.status);
			if (bucketRank[nextBucket] >= bucketRank[existing.latestBucket]) {
				existing.latestBucket = nextBucket;
				existing.latestStatus = reportStatusLabel(report.status);
			}
			map.set(key, existing);
		}
	}

	for (const entry of timeline) {
		if (entry.direction !== "inbound") continue;
		const key = entry.canonicalKey;
		const existing = map.get(key) ?? {
			provider: entry.provider,
			contacts: new Set<string>(),
			channels: new Set<string>(["E-Mail"]),
			sites: new Set<string>(),
			reportCount: 0,
			replyCount: 0,
			tickets: new Set<string>(),
			latestStatus: "Antwort erhalten",
			latestBucket: "confirmed" as const,
			hasOriginDisclosure: false,
		};
		existing.replyCount += 1;
		existing.sites.add(entry.siteHost);
		if (entry.ticketId) existing.tickets.add(entry.ticketId);
		if (entry.highlight === "origin_disclosure") existing.hasOriginDisclosure = true;
		if (entry.highlight === "takedown_confirmed") {
			existing.latestBucket = "confirmed";
			existing.latestStatus = "Gesperrt (bestätigt)";
		}
		map.set(key, existing);
	}

	return [...map.values()]
		.map((v) => ({
			provider: v.provider,
			contacts: [...v.contacts],
			channels: [...v.channels],
			siteCount: v.sites.size,
			reportCount: v.reportCount,
			replyCount: v.replyCount,
			tickets: [...v.tickets],
			latestStatus: v.latestStatus,
			latestBucket: v.latestBucket,
			hasOriginDisclosure: v.hasOriginDisclosure,
		}))
		.sort((a, b) => b.replyCount - a.replyCount || b.siteCount - a.siteCount || a.provider.localeCompare(b.provider));
}

/**
 * Extracts explicit CDN/Proxy -> Origin Hoster relationships from infrastructure provenance,
 * shared CDN/hosting site links, and Cloudflare origin-disclosure correspondence so that
 * 01_Strafanzeige and 03_Anlage always name the origin server and link it to Cloudflare's reply.
 */
export function extractOriginDisclosures(
	dossier: Dossier,
	timeline: readonly ProviderTimelineEntry[] = [],
): OriginDisclosureLink[] {
	const infra = filterRelevantInfrastructure(dossier.infrastructure);
	const cdnNodes = infra.filter((n) => n.role === "cdn");
	const defaultProxyName = cdnNodes[0] ? nodeHolder(cdnNodes[0], "de") : "Cloudflare, Inc.";
	const links = new Map<string, OriginDisclosureLink>();

	const earliestOriginReplyDate = timeline.find(
		(e) => e.direction === "inbound" && e.highlight === "origin_disclosure",
	)?.occurredAt;

	const buildSentence = (
		proxyName: string,
		originName: string,
		originResources: string[],
		originCountry: string | undefined,
		domains: string[],
		method: "disclosed" | "discovered",
		observedAt?: string,
	): string => {
		const datePhrase = observedAt ? ` vom ${germanDate(observedAt)}` : "";
		const domainPhrase = domains.length
			? ` für ${domains.slice(0, 3).join(", ")}${domains.length > 3 ? ` (+${domains.length - 3} weitere)` : ""}`
			: "";
		const metaParts = [
			originResources.length ? originResources.slice(0, 3).join(", ") : undefined,
			originCountry ? `${countryName(originCountry).de} (${originCountry})` : undefined,
		].filter(Boolean);
		const meta = metaParts.length ? ` (${metaParts.join(", ")})` : "";
		if (method === "disclosed") {
			return `${proxyName} (vorgeschalteter Schutzdienst/CDN) benannte in seiner Antwort${datePhrase} als tatsächlichen Serverbetreiber (Origin-Hoster)${domainPhrase}: ${originName}${meta}.`;
		}
		return `Durch direkten technischen Servernachweis hinter ${proxyName} als tatsächlicher Serverbetreiber (Origin-Hoster) identifiziert${domainPhrase}: ${originName}${meta}.`;
	};

	for (const node of infra) {
		if (node.role === "hosting") {
			const hasExplicitProv = Boolean(node.originProvenance);
			const sharesSiteWithCdn = cdnNodes.some((cdn) => cdn.sites.some((s) => node.sites.includes(s)));
			const inferredFromHosts = Boolean(node.hosts?.length && cdnNodes.length);
			const inferredFromReply = Boolean(sharesSiteWithCdn && earliestOriginReplyDate);
			if (!hasExplicitProv && !inferredFromHosts && !inferredFromReply) continue;

			const rawProxy = node.originProvenance?.proxy ?? defaultProxyName;
			const proxyName = providerLead(rawProxy)?.holder.de ?? rawProxy;
			const originName = nodeHolder(node, "de");
			const method: "disclosed" | "discovered" =
				node.originProvenance?.method ?? (earliestOriginReplyDate ? "disclosed" : "discovered");
			const observedAt = node.originProvenance?.observedAt ?? (method === "disclosed" ? earliestOriginReplyDate : undefined);
			const domains = node.hosts?.length
				? node.hosts
				: [...new Set(node.sites.map((u) => {
					try { return new URL(u).host; } catch { return u; }
				}))];
			const originCountry = node.country ?? node.serverCountry ?? node.networkCountry;
			const key = `${proxyName.toLowerCase()}=>${originName.toLowerCase()}`;
			links.set(key, {
				proxyName,
				originName,
				originResources: node.resources,
				...(originCountry ? { originCountry } : {}),
				domains,
				method,
				...(observedAt ? { observedAt } : {}),
				sentenceDe: buildSentence(proxyName, originName, node.resources, originCountry, domains, method, observedAt),
			});
		} else if (node.role === "operator_server" && node.via && node.originHost) {
			const proxyName = providerLead(node.via)?.holder.de ?? node.via;
			const originName = node.originHost;
			const originCountry = node.country ?? node.networkCountry;
			const key = `${proxyName.toLowerCase()}=>${originName.toLowerCase()}`;
			if (!links.has(key)) {
				links.set(key, {
					proxyName,
					originName,
					originResources: node.resources,
					...(originCountry ? { originCountry } : {}),
					domains: [node.name],
					method: "disclosed",
					...(earliestOriginReplyDate ? { observedAt: earliestOriginReplyDate } : {}),
					sentenceDe: buildSentence(proxyName, originName, node.resources, originCountry, [node.name], "disclosed", earliestOriginReplyDate),
				});
			}
		}
	}

	return [...links.values()];
}

/**
 * Extracts 4–6 key chronological milestones for the visual Campaign Timeline chart.
 */
export function buildCampaignMilestones(dossier: Dossier, timeline: readonly ProviderTimelineEntry[]): CampaignMilestone[] {
	const milestones: CampaignMilestone[] = [];

	const firstSeenMs = parseMs(dossier.firstSeenAt);
	const registrations = dossier.sites
		.filter((s) => s.registeredAt)
		.map((s) => ({ at: s.registeredAt!, ms: parseMs(s.registeredAt), host: s.host }))
		.filter((r) => r.ms < firstSeenMs && firstSeenMs - r.ms <= 90 * 86_400_000)
		.sort((a, b) => a.ms - b.ms);
	if (registrations[0]) {
		milestones.push({
			at: registrations[0].at,
			sortMs: registrations[0].ms,
			kind: "discovery",
			label: "Registrierung",
			detail: truncateText(registrations[0].host, 24),
		});
	}

	milestones.push({
		at: dossier.firstSeenAt,
		sortMs: firstSeenMs,
		kind: "evidence",
		label: "Erste Sicherung",
		detail: `${dossier.sites.length} ${dossier.sites.length === 1 ? "Website" : "Websites"} gesichert`,
	});

	const outboundReports = timeline.filter((e) => e.direction === "outbound" && e.sortMs < Number.MAX_SAFE_INTEGER);
	if (outboundReports[0]) {
		milestones.push({
			at: outboundReports[0].occurredAt,
			sortMs: outboundReports[0].sortMs,
			kind: "report",
			label: "Erste Meldung",
			detail: `${truncateText(outboundReports[0].provider, 16)}${outboundReports.length > 1 ? ` (+${outboundReports.length - 1})` : ""}`,
		});
	}

	const inboundReplies = timeline.filter((e) => e.direction === "inbound" && e.sortMs < Number.MAX_SAFE_INTEGER);
	const originReply = inboundReplies.find((e) => e.highlight === "origin_disclosure");
	const takedownReply = inboundReplies.find((e) => e.highlight === "takedown_confirmed" && e !== originReply);
	const firstReply = inboundReplies[0];

	if (originReply) {
		milestones.push({
			at: originReply.occurredAt,
			sortMs: originReply.sortMs,
			kind: "reply",
			label: "Hoster benannt",
			detail: `${truncateText(originReply.provider, 18)} nennt Origin`,
		});
	} else if (firstReply) {
		milestones.push({
			at: firstReply.occurredAt,
			sortMs: firstReply.sortMs,
			kind: "reply",
			label: "Erste Antwort",
			detail: `${truncateText(firstReply.provider, 16)}${inboundReplies.length > 1 ? ` (${inboundReplies.length}x)` : ""}`,
		});
	}

	if (takedownReply) {
		milestones.push({
			at: takedownReply.occurredAt,
			sortMs: takedownReply.sortMs,
			kind: "reply",
			label: "Sperrbestätigung",
			detail: `${truncateText(takedownReply.provider, 18)}`,
		});
	}

	const lastSeenMs = parseMs(dossier.lastSeenAt);
	if (dossier.sites.length > 1 && lastSeenMs - firstSeenMs > 2 * 3_600_000) {
		milestones.push({
			at: dossier.lastSeenAt,
			sortMs: lastSeenMs,
			kind: "discovery",
			label: "Letzte Website",
			detail: `Kampagne: ${dossier.sites.length} Seiten`,
		});
	}

	milestones.push({
		at: dossier.generatedAt,
		sortMs: parseMs(dossier.generatedAt),
		kind: "filing",
		label: "Strafanzeige",
		detail: "Anzeige erstellt",
	});

	const sorted = milestones.sort((a, b) => a.sortMs - b.sortMs);
	if (sorted.length <= 6) return sorted;
	return [...sorted.slice(0, 5), sorted.at(-1)!];
}
