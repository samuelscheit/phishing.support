import { normalizeMailbox, uniqueStrings } from "./records";
import type { JsonRecord } from "./types";

function extractWhoisValues(raw: string, labels: RegExp[]): string[] {
	const values: string[] = [];
	for (const line of raw.split(/\r?\n/)) {
		for (const label of labels) {
			const matched = line.match(label);
			if (!matched?.[1]) continue;
			values.push(matched[1].trim());
			break;
		}
	}
	return values;
}

/**
 * Port-43 data is intentionally parsed narrowly. An arbitrary `email:` field
 * is not an abuse contact; only a field whose label explicitly says abuse is
 * eligible for an external recipient.
 */
export function parseExplicitWhoisAbuseMailboxes(raw: string): string[] {
	const labels = [
		/^\s*abuse-mailbox\s*:\s*(.+?)\s*$/i,
		/^\s*abuse(?:\s+(?:contact\s+)?)?(?:e-?mail|email)\s*:\s*(.+?)\s*$/i,
		/^\s*registrar\s+abuse\s+contact\s+(?:e-?mail|email)\s*:\s*(.+?)\s*$/i,
	];
	const values = extractWhoisValues(raw, labels).flatMap((value) => value.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? []);
	return uniqueStrings(values.map((value) => normalizeMailbox(value)));
}

export function parseWhoisNetworkMetadata(raw: string): JsonRecord {
	const first = (labels: RegExp[]) => extractWhoisValues(raw, labels)[0];
	return {
		netname: first([/^\s*netname\s*:\s*(.+?)\s*$/i]),
		descriptions: extractWhoisValues(raw, [/^\s*(?:descr|description)\s*:\s*(.+?)\s*$/i]).slice(0, 30),
		organization: first([/^\s*(?:org(?:anisation|anization)?|owner)\s*:\s*(.+?)\s*$/i]),
	};
}

/** Extract an explicit `Registrar IANA ID:` from port-43 WHOIS output. */
export function parseWhoisRegistrarId(raw: string): number | undefined {
	const value = extractWhoisValues(raw, [/^\s*registrar\s+iana\s+id\s*:\s*(\d{1,8})\s*$/i])[0];
	if (!value) return undefined;
	const id = Number(value);
	return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

const UNDISCLOSED_WHOIS_VALUE = /^(?:<data not disclosed>|not disclosed|redacted(?: for privacy)?|n\/a|none|-)$/i;

function cleanWhoisRegistrarName(value: string): string | undefined {
	const stripped = value.replace(/\s*\(\s*https?:\/\/[^)]+\)\s*$/i, "").trim();
	if (!stripped || UNDISCLOSED_WHOIS_VALUE.test(stripped)) return undefined;
	return stripped;
}

/**
 * Extract the registrar name from port-43 WHOIS output. Handles both inline
 * labels (`registrar: Gransy s.r.o. ( https://nic.at/registrar/609 )`) and
 * indented `Registrar:` blocks (e.g. `.eu`, `.be`, `.it`).
 */
export function parseWhoisRegistrarName(raw: string): string | undefined {
	const inline = extractWhoisValues(raw, [
		/^\s*(?:sponsoring\s+)?registrar(?:\s+name)?\s*:\s*(.+?)\s*$/i,
	]);
	for (const candidate of inline) {
		const cleaned = cleanWhoisRegistrarName(candidate);
		if (cleaned) return cleaned;
	}
	const lines = raw.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		if (!/^\s*registrar\s*:?\s*$/i.test(lines[i]!)) continue;
		for (let j = i + 1; j < lines.length; j++) {
			const next = lines[j]!;
			if (!/^\s+/.test(next)) break;
			const matched = next.match(/^\s+(?:name|organi[sz]ation)\s*:\s*(.+?)\s*$/i);
			if (matched?.[1]) {
				const cleaned = cleanWhoisRegistrarName(matched[1]);
				if (cleaned) return cleaned;
			}
		}
	}
	return undefined;
}
