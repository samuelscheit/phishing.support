import type { Dossier, DossierMail, DossierSite } from "../dossier";
import { channelLabel, reportStatusBucket, reportStatusLabel, truncateText } from "./types";

export type TimelineEntryDirection = "outbound" | "inbound";

export type ProviderTimelineEntry = {
	occurredAt: string;
	sortMs: number;
	direction: TimelineEntryDirection;
	provider: string;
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

function parseMs(iso: string | undefined): number {
	if (!iso) return Number.MAX_SAFE_INTEGER;
	const ms = Date.parse(iso);
	return Number.isNaN(ms) ? Number.MAX_SAFE_INTEGER : ms;
}

function detectMailHighlight(subject: string | undefined, body: string | undefined): ProviderTimelineEntry["highlight"] {
	const haystack = `${subject ?? ""}\n${body ?? ""}`.toLowerCase();
	if (/origin|disclos|hosting provider|backend server|referred your report|weitergeleitet|upstream|hosting-anbieter/.test(haystack)) {
		return "origin_disclosure";
	}
	if (/suspend|taken down|removed|disabled|terminated|gesperrt|abgeschaltet|deaktiviert|gelöscht|offline|blocked/.test(haystack)) {
		return "takedown_confirmed";
	}
	if (/preserv|retained|aufbewahr|gesichert|hold/.test(haystack)) {
		return "preservation_ack";
	}
	if (/cannot take action|unable to|reject|declined|abgelehnt|no violation|insufficient/.test(haystack)) {
		return "rejected";
	}
	return undefined;
}

/** Extracts clean plain-text body snippet from a raw RFC-822 .eml message when `mail.text` is absent. */
export function extractPlainTextFromEml(rawBytes: Uint8Array): string | undefined {
	const raw = Buffer.from(rawBytes).toString("utf8");
	const splitIdx = raw.search(/\r?\n\r?\n/);
	if (splitIdx === -1) return undefined;
	let body = raw.slice(splitIdx).trim();

	// If multipart, grab the first text/plain section if present.
	const plainMatch = body.match(/content-type:\s*text\/plain[^\n]*\r?\n(?:[^\n]*\r?\n)*?\r?\n([\s\S]*?)(?:\r?\n--[A-Za-z0-9'()+_,-./:=? ]+|$)/i);
	if (plainMatch?.[1]) {
		body = plainMatch[1];
	}

	// Decode basic quoted-printable soft breaks and common UTF-8 sequences.
	body = body
		.replace(/=\r?\n/g, "")
		.replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => {
			const code = Number.parseInt(hex, 16);
			return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : " ";
		});

	// Strip HTML tags if it was an HTML-only body.
	if (/<html|<body|<div|<p>/i.test(body)) {
		body = body
			.replace(/<style[\s\S]*?<\/style>/gi, " ")
			.replace(/<script[\s\S]*?<\/script>/gi, " ")
			.replace(/<[^>]+>/g, " ");
	}

	// Remove quoted reply blocks (`> ...`) and email signature separators (`-- `).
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
 * Builds a unified chronological timeline of every outbound provider report and
 * every exchanged correspondence message (outbound & inbound replies) across all sites.
 */
export async function buildProviderTimeline(
	dossier: Dossier,
	loadMail?: (reportId: bigint, artifactId: bigint) => Promise<Uint8Array | undefined>,
): Promise<ProviderTimelineEntry[]> {
	const entries: ProviderTimelineEntry[] = [];

	for (const site of dossier.sites) {
		// Track outbound mails that match a report within 10 minutes so we enrich rather than duplicate noise.
		const matchedOutboundMailIndexes = new Set<number>();

		for (const report of site.reports) {
			const reportMs = parseMs(report.reportedAt);
			let matchedMail: DossierMail | undefined;
			let matchedMailIdx = -1;
			if (report.reportedAt) {
				for (const [idx, mail] of site.correspondence.entries()) {
					if (matchedOutboundMailIndexes.has(idx)) continue;
					if (mail.direction !== "outbound") continue;
					const sameProvider =
						mail.provider.toLowerCase() === report.provider.toLowerCase() ||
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
				provider: report.provider,
				channel: channelLabel(report.channel),
				party: report.contact ?? (matchedMail?.to.join(", ") || report.target || "–"),
				status: reportStatusLabel(report.status),
				statusBucket: bucket,
				...(report.confirmationId ? { ticketId: report.confirmationId } : {}),
				siteHost: site.host,
				subject: matchedMail?.subject ?? `Missbrauchsmeldung zu ${site.host}${report.target ? ` (${report.target})` : ""}`,
				...(excerpt ? { excerpt } : {}),
			});
		}

		for (const [idx, mail] of site.correspondence.entries()) {
			if (matchedOutboundMailIndexes.has(idx)) continue;
			const excerpt = await resolveMailExcerpt(mail, loadMail);
			const highlight = mail.direction === "inbound" ? detectMailHighlight(mail.subject, excerpt) : undefined;
			// Try to find ticket ID in subject if present (e.g. [Ticket #12345], [Case 98765], or [HTZ-2026-99410])
			const ticketMatch =
				mail.subject?.match(/(?:ticket|case|ref|vorgang|id)[#:\s-]*([A-Z0-9-]{4,24})/i) ??
				mail.subject?.match(/\[([A-Z]{2,5}-\d{4}-\d{3,10}|[A-Z]{2,5}-\d{4,10})\]/);
			entries.push({
				occurredAt: mail.occurredAt,
				sortMs: parseMs(mail.occurredAt),
				direction: mail.direction,
				provider: mail.provider,
				channel: "E-Mail",
				party: mail.direction === "inbound" ? (mail.from ?? mail.provider) : (mail.to.join(", ") || mail.provider),
				status: mail.direction === "inbound" ? "Antwort erhalten" : "E-Mail gesendet",
				statusBucket: mail.direction === "inbound" ? "reply" : "submitted",
				...(ticketMatch?.[1] ? { ticketId: ticketMatch[1] } : {}),
				siteHost: site.host,
				subject: mail.subject ?? (mail.direction === "inbound" ? `Antwort von ${mail.provider}` : `Nachricht an ${mail.provider}`),
				...(excerpt ? { excerpt } : {}),
				...(highlight ? { highlight } : {}),
			});
		}
	}

	return entries.sort((a, b) => a.sortMs - b.sortMs || (a.direction === "outbound" ? -1 : 1));
}

export function computeReportingStats(dossier: Dossier, timeline: readonly ProviderTimelineEntry[]): ReportingStats {
	const providers = new Set<string>();
	let confirmed = 0;
	let submitted = 0;
	let pending = 0;
	let failed = 0;
	let totalReports = 0;

	for (const site of dossier.sites) {
		for (const report of site.reports) {
			totalReports += 1;
			providers.add(report.provider.toLowerCase());
			const bucket = reportStatusBucket(report.status);
			if (bucket === "confirmed") confirmed += 1;
			else if (bucket === "submitted") submitted += 1;
			else if (bucket === "pending") pending += 1;
			else failed += 1;
		}
		for (const mail of site.correspondence) {
			providers.add(mail.provider.toLowerCase());
		}
	}

	const inboundReplies = timeline.filter((e) => e.direction === "inbound").length;
	const outboundMails = dossier.sites.reduce((sum, s) => sum + s.correspondence.filter((m) => m.direction === "outbound").length, 0);
	const originDisclosures = timeline.filter((e) => e.highlight === "origin_disclosure").length;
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
		for (const report of site.reports) {
			const key = report.provider.toLowerCase();
			const existing = map.get(key) ?? {
				provider: report.provider,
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
		const key = entry.provider.toLowerCase();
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
 * Extracts 4–6 key chronological milestones for the visual Campaign Timeline chart.
 */
export function buildCampaignMilestones(dossier: Dossier, timeline: readonly ProviderTimelineEntry[]): CampaignMilestone[] {
	const milestones: CampaignMilestone[] = [];

	// 1. Earliest domain registration if available and reasonably recent (within 90 days before firstSeenAt).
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

	// 2. First sighting & evidence capture.
	milestones.push({
		at: dossier.firstSeenAt,
		sortMs: firstSeenMs,
		kind: "evidence",
		label: "Erste Sichtung",
		detail: `${dossier.sites.length} ${dossier.sites.length === 1 ? "Website" : "Websites"} gesichert`,
	});

	// 3. First provider report.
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

	// 4. Key inbound provider reply (preferring origin disclosure or takedown confirmation).
	const inboundReplies = timeline.filter((e) => e.direction === "inbound" && e.sortMs < Number.MAX_SAFE_INTEGER);
	const originReply = inboundReplies.find((e) => e.highlight === "origin_disclosure");
	const takedownReply = inboundReplies.find((e) => e.highlight === "takedown_confirmed" && e !== originReply);
	const firstReply = inboundReplies[0];

	if (originReply) {
		milestones.push({
			at: originReply.occurredAt,
			sortMs: originReply.sortMs,
			kind: "reply",
			label: "Origin-Hinweis",
			detail: `${truncateText(originReply.provider, 18)} nennt Hoster`,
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

	// 5. Latest sighting if meaningfully after first sighting (> 2 hours).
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

	// 6. Current filing / dossier generation.
	milestones.push({
		at: dossier.generatedAt,
		sortMs: parseMs(dossier.generatedAt),
		kind: "filing",
		label: "Strafanzeige",
		detail: "ERVV / MJP erstellt",
	});

	const sorted = milestones.sort((a, b) => a.sortMs - b.sortMs);
	if (sorted.length <= 6) return sorted;
	// Always keep the first (earliest) and last (Strafanzeige) milestones, selecting evenly from the middle.
	return [...sorted.slice(0, 5), sorted.at(-1)!];
}
