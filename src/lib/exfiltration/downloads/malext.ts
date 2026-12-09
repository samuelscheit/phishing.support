import type { FetchLike } from "../../http/fetch";
import { CHROME_EXTENSION_ID } from "../../malware/extension_id";
import { fetchText } from "../../network/bounded_fetch";

/**
 * MalExt Sentry (`malext.io` / `toborrm9/malicious_extension_sentry`) IOC feed:
 * tracks malicious, spyware, adware, and policy-violating Chrome, Edge, and
 * sideloaded browser extensions by extension ID and package SHA-256.
 *
 * Data is licensed under CC BY 4.0:
 *   Extension IOC data from malext.io (malicious_extension_sentry), licensed under CC BY 4.0.
 *   https://github.com/toborrm9/malicious_extension_sentry
 */

export const MALEXT_DETAILED_CSV_URL = "https://raw.githubusercontent.com/toborrm9/malicious_extension_sentry/refs/heads/main/malicious_extensions_detailed.csv";
/** Refresh the ~2 MB CSV at most every 6 hours. */
const MALEXT_TTL_MS = 6 * 60 * 60 * 1000;
/** ~9,000 rows are currently ~2.1 MB; cap safely above expected growth. */
const MAX_MALEXT_CSV_BYTES = 16 * 1024 * 1024;
const SHA256_HEX = /^[a-f0-9]{64}$/;

export type MalExtIndicator = {
	extensionId: string;
	name: string;
	reason: string;
	source: string;
	insertDate: string;
	blocklist: boolean;
	store: string;
	version?: string;
	sha256?: string;
};

export type MalExtIndex = {
	byExtensionId: ReadonlyMap<string, MalExtIndicator[]>;
	bySha256: ReadonlyMap<string, MalExtIndicator[]>;
	totalIndicators: number;
};

export type MalExtMatch = {
	extensionId: string;
	name: string;
	reason: string;
	/** Absent for informational-only reasons such as `Policy Violation` or `Removal reason Unknown`. */
	verdict?: "malicious" | "suspicious";
	source?: string;
	insertDate?: string;
	blocklist: boolean;
	store?: string;
	referenceUrl: string;
};

export type MalExtLookupResult =
	| { provider: "malext"; state: "known"; verdict: "malicious" | "suspicious"; indicator: MalExtIndicator; referenceUrl: string; analysisId?: string }
	| { provider: "malext"; state: "not_found"; informationalIndicator?: MalExtIndicator; referenceUrl?: string }
	| { provider: "malext"; state: "unavailable"; reason: string };

export type MalExtDependencies = {
	fetch?: FetchLike;
	now?: () => number;
	signal?: AbortSignal;
};

/** Direct search link on malext.io for an extension ID or SHA-256 hash. */
export function malExtLookupUrl(query: string): string {
	return `https://malext.io/?q=${encodeURIComponent(query.trim())}`;
}

/**
 * Tiered severity mapping for MalExt Sentry's `reason` column:
 * - High-confidence threats (`Malware`, `Spyware`) -> `malicious`
 * - Medium-severity threats (`Adware`, `Search Hijacking`, `Bundling Unwanted Software`,
 *   `Potentially Unwanted Software`, `In store but Suspicious`) -> `suspicious`
 * - Non-malware removals (`Policy Violation`, `Removal reason Unknown`,
 *   `In store but not whitelisted`, `Critical Vulnerability`, etc.) -> `undefined`
 *   (surfaced only as informational context, never as a standalone malware verdict).
 */
export function malExtVerdictForReason(reason: string): "malicious" | "suspicious" | undefined {
	switch (reason.trim().toLowerCase()) {
		case "malware":
		case "spyware":
			return "malicious";
		case "adware":
		case "search hijacking":
		case "bundling unwanted software":
		case "potentially unwanted software":
		case "in store but suspicious":
			return "suspicious";
		default:
			return undefined;
	}
}

/** RFC 4180 CSV parser supporting quoted fields, embedded commas, escaped quotes, and CRLF. */
function parseCsvRows(raw: string): string[][] {
	const text = raw.replace(/^\uFEFF/, "");
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let inQuotes = false;

	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (inQuotes) {
			if (ch === "\"") {
				if (text[i + 1] === "\"") {
					field += "\"";
					i++;
				} else {
					inQuotes = false;
				}
			} else {
				field += ch;
			}
			continue;
		}
		if (ch === "\"") {
			inQuotes = true;
		} else if (ch === ",") {
			row.push(field);
			field = "";
		} else if (ch === "\r") {
			// ignore CR before LF
		} else if (ch === "\n") {
			row.push(field);
			if (row.some((cell) => cell.length > 0)) rows.push(row);
			row = [];
			field = "";
		} else {
			field += ch;
		}
	}
	if (field.length > 0 || row.length > 0) {
		row.push(field);
		if (row.some((cell) => cell.length > 0)) rows.push(row);
	}
	return rows;
}

/** Parse `malicious_extensions_detailed.csv` into an indexed lookup structure. */
export function parseMalExtCsv(csv: string): MalExtIndex {
	const rows = parseCsvRows(csv);
	if (rows.length < 2) throw new Error("MalExt CSV is empty or missing header.");
	const header = rows[0]!.map((column) => column.trim().toLowerCase());
	const col = (name: string) => header.indexOf(name);

	const idIdx = col("extension_id");
	const nameIdx = col("name");
	const reasonIdx = col("reason");
	const sourceIdx = col("source");
	const dateIdx = col("insert_date_fmt");
	const blocklistIdx = col("blocklist");
	const storeIdx = col("store");
	const versionIdx = col("version");
	const shaIdx = col("sha256");

	if (idIdx < 0 || reasonIdx < 0) {
		throw new Error("MalExt CSV header is missing required extension_id or reason columns.");
	}

	const byExtensionId = new Map<string, MalExtIndicator[]>();
	const bySha256 = new Map<string, MalExtIndicator[]>();
	let totalIndicators = 0;

	const cell = (row: readonly string[], index: number): string => (index >= 0 && index < row.length ? row[index]!.trim() : "");

	for (let i = 1; i < rows.length; i++) {
		const row = rows[i]!;
		const extensionId = cell(row, idIdx).toLowerCase();
		const rawSha = cell(row, shaIdx).toLowerCase();
		const sha256 = SHA256_HEX.test(rawSha) ? rawSha : undefined;
		if (!extensionId && !sha256) continue;

		const version = cell(row, versionIdx) || undefined;
		const indicator: MalExtIndicator = {
			extensionId,
			name: cell(row, nameIdx),
			reason: cell(row, reasonIdx),
			source: cell(row, sourceIdx),
			insertDate: cell(row, dateIdx),
			blocklist: cell(row, blocklistIdx).toLowerCase() === "true",
			store: cell(row, storeIdx),
			...(version ? { version } : {}),
			...(sha256 ? { sha256 } : {}),
		};
		totalIndicators++;
		if (extensionId) {
			let list = byExtensionId.get(extensionId);
			if (!list) {
				list = [];
				byExtensionId.set(extensionId, list);
			}
			list.push(indicator);
		}
		if (sha256) {
			let list = bySha256.get(sha256);
			if (!list) {
				list = [];
				bySha256.set(sha256, list);
			}
			list.push(indicator);
		}
	}

	if (totalIndicators === 0) throw new Error("MalExt CSV held zero valid indicators.");
	return { byExtensionId, bySha256, totalIndicators };
}

let cached: { loadedAt: number; index: Promise<MalExtIndex> } | undefined;
let lastKnownGood: MalExtIndex | undefined;

async function downloadMalExtIndex(dependencies: MalExtDependencies): Promise<MalExtIndex> {
	const csv = await fetchText(
		MALEXT_DETAILED_CSV_URL,
		{ headers: { Accept: "text/csv, text/plain" }, ...(dependencies.signal ? { signal: dependencies.signal } : {}) },
		{
			fetch: dependencies.fetch,
			timeoutMs: 30_000,
			attempts: 2,
			retryDelayMs: 1_000,
			maxResponseBytes: MAX_MALEXT_CSV_BYTES,
		},
	);
	if (!csv) throw new Error("MalExt Sentry CSV download returned no content.");
	const parsed = parseMalExtCsv(csv);
	lastKnownGood = parsed;
	return parsed;
}

/**
 * The MalExt Sentry IOC index, downloaded at most every 6 hours and shared by
 * every caller. A failed refresh falls back to the last known good index if
 * one was previously loaded, and clears the cache slot so a later caller retries.
 */
export function loadMalExtIndex(dependencies: MalExtDependencies = {}): Promise<MalExtIndex> {
	const now = (dependencies.now ?? Date.now)();
	if (cached && now - cached.loadedAt < MALEXT_TTL_MS) return cached.index;
	const entry = {
		loadedAt: now,
		index: downloadMalExtIndex(dependencies).catch((error) => {
			if (cached === entry) cached = undefined;
			if (lastKnownGood) return lastKnownGood;
			throw error;
		}),
	};
	cached = entry;
	return entry.index;
}

/** Forget the cached MalExt index; a test seam. */
export function resetMalExtIndex(): void {
	cached = undefined;
	lastKnownGood = undefined;
}

function severityRank(indicator: MalExtIndicator): number {
	const verdict = malExtVerdictForReason(indicator.reason);
	if (verdict === "malicious") return 2;
	if (verdict === "suspicious") return 1;
	return 0;
}

function selectBestIndicator(candidates: readonly MalExtIndicator[]): MalExtIndicator | undefined {
	if (candidates.length === 0) return undefined;
	return [...candidates].sort((a, b) =>
		severityRank(b) - severityRank(a)
		|| Number(b.blocklist) - Number(a.blocklist)
		|| b.insertDate.localeCompare(a.insertDate),
	)[0];
}

/** Convert a MalExt indicator into the compact match shape stored on cases and reports. */
export function toMalExtMatch(indicator: MalExtIndicator): MalExtMatch {
	const verdict = malExtVerdictForReason(indicator.reason);
	const query = indicator.extensionId || indicator.sha256 || indicator.name;
	return {
		extensionId: indicator.extensionId,
		name: indicator.name,
		reason: indicator.reason,
		...(verdict ? { verdict } : {}),
		...(indicator.source ? { source: indicator.source } : {}),
		...(indicator.insertDate ? { insertDate: indicator.insertDate } : {}),
		blocklist: indicator.blocklist,
		...(indicator.store ? { store: indicator.store } : {}),
		referenceUrl: malExtLookupUrl(query),
	};
}

/**
 * Look up a browser extension by its 32-char extension ID and/or package SHA-256
 * against the cached MalExt Sentry IOC index.
 */
export async function lookupMalExt(params: {
	sha256?: string;
	extensionId?: string;
	loadIndex?: (dependencies?: MalExtDependencies) => Promise<MalExtIndex>;
	fetch?: FetchLike;
	signal?: AbortSignal;
}): Promise<MalExtLookupResult> {
	const provider = "malext" as const;
	const sha256 = params.sha256?.trim().toLowerCase();
	const extensionId = params.extensionId?.trim().toLowerCase();
	const validSha = sha256 && SHA256_HEX.test(sha256) ? sha256 : undefined;
	const validId = extensionId && CHROME_EXTENSION_ID.test(extensionId) ? extensionId : undefined;
	if (!validSha && !validId) return { provider, state: "not_found" };

	let index: MalExtIndex;
	try {
		index = await (params.loadIndex ?? loadMalExtIndex)({
			...(params.fetch ? { fetch: params.fetch } : {}),
			...(params.signal ? { signal: params.signal } : {}),
		});
	} catch (error) {
		return { provider, state: "unavailable", reason: error instanceof Error ? error.message : "feed unavailable" };
	}

	const matches: MalExtIndicator[] = [];
	if (validId) matches.push(...(index.byExtensionId.get(validId) ?? []));
	if (validSha) matches.push(...(index.bySha256.get(validSha) ?? []));
	const best = selectBestIndicator(matches);
	if (!best) return { provider, state: "not_found" };

	const referenceUrl = malExtLookupUrl(best.extensionId || best.sha256 || validId || validSha!);
	const verdict = malExtVerdictForReason(best.reason);
	if (verdict) {
		return { provider, state: "known", verdict, indicator: best, referenceUrl, ...(best.extensionId ? { analysisId: best.extensionId } : {}) };
	}
	return { provider, state: "not_found", informationalIndicator: best, referenceUrl };
}
