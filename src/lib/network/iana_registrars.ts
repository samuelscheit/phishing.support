import { fetchText } from "./bounded_fetch";
import { DAY_MS } from "../util/date_time";

/**
 * Lookup over IANA's official Registrar IDs registry
 * (https://www.iana.org/assignments/registrar-ids/registrar-ids-1.csv).
 *
 * Used when a ccTLD port-43 WHOIS record names the registrar (e.g. nic.at
 * returning `Gransy s.r.o. ( https://nic.at/registrar/609 )`) without an IANA
 * registrar ID or abuse mailbox. Matching is strictly exact on normalized legal
 * name among Accredited registrars; ambiguous names never match.
 */

export type IanaRegistrar = {
	id: number;
	name: string;
	rdapBaseUrl?: string;
};

export type IanaRegistrarLookup = (query: { id?: number; name?: string }) => Promise<IanaRegistrar | undefined>;

const IANA_REGISTRARS_CSV_URL = "https://www.iana.org/assignments/registrar-ids/registrar-ids-1.csv";
const REFRESH_MS = DAY_MS;

/**
 * Normalize a registrar's legal name for exact cross-registry matching
 * (e.g. `Gransy s.r.o. ( https://nic.at/registrar/609 )` and `Gransy, s.r.o.`
 * both normalize to `gransy sro`).
 */
export function normalizeRegistrarName(name: string): string {
	return name
		.replace(/\s*\(\s*https?:\/\/[^)]+\)\s*$/i, "")
		.toLowerCase()
		.replace(/[.,'"]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function parseCsvRow(line: string): string[] {
	const fields: string[] = [];
	let current = "";
	let inQuotes = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i]!;
		if (inQuotes) {
			if (ch === "\"") {
				if (line[i + 1] === "\"") {
					current += "\"";
					i++;
				} else {
					inQuotes = false;
				}
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "\"") {
			inQuotes = true;
		} else if (ch === ",") {
			fields.push(current);
			current = "";
		} else {
			current += ch;
		}
	}
	fields.push(current);
	return fields;
}

/** Parse IANA's `registrar-ids-1.csv` into Accredited registrar entries. */
export function parseIanaRegistrarCsv(csv: string): IanaRegistrar[] {
	const lines = csv.split(/\r?\n/);
	const result: IanaRegistrar[] = [];
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i]?.trim();
		if (!line) continue;
		const [idText, nameText, statusText, rdapText] = parseCsvRow(line);
		if (!idText || !nameText || statusText?.trim() !== "Accredited") continue;
		const id = Number(idText.trim());
		if (!Number.isSafeInteger(id) || id <= 0) continue;
		const name = nameText.trim();
		if (!name) continue;
		const rdapRaw = rdapText?.trim();
		const rdapBaseUrl = rdapRaw && /^https:\/\//i.test(rdapRaw) ? rdapRaw : undefined;
		result.push({ id, name, ...(rdapBaseUrl ? { rdapBaseUrl } : {}) });
	}
	return result;
}

type RegistrarIndex = {
	byId: Map<number, IanaRegistrar>;
	byName: Map<string, IanaRegistrar | "ambiguous">;
};

function buildIndex(registrars: readonly IanaRegistrar[]): RegistrarIndex {
	const byId = new Map<number, IanaRegistrar>();
	const byName = new Map<string, IanaRegistrar | "ambiguous">();
	for (const registrar of registrars) {
		byId.set(registrar.id, registrar);
		const key = normalizeRegistrarName(registrar.name);
		if (!key) continue;
		byName.set(key, byName.has(key) ? "ambiguous" : registrar);
	}
	return { byId, byName };
}

/**
 * Create a cached lookup over IANA's registrar CSV. Reloaded daily; failed
 * loads are not cached so the next lookup retries.
 */
export function createIanaRegistrarLookup(load: () => Promise<string>, now: () => number = Date.now): IanaRegistrarLookup {
	let cached: { loadedAt: number; index: Promise<RegistrarIndex> } | undefined;
	const loadIndex = (): Promise<RegistrarIndex> => {
		if (cached && now() - cached.loadedAt < REFRESH_MS) return cached.index;
		const index = load().then((csv) => buildIndex(parseIanaRegistrarCsv(csv)));
		const entry = { loadedAt: now(), index };
		cached = entry;
		index.catch(() => {
			if (cached === entry) cached = undefined;
		});
		return index;
	};

	return async (query) => {
		if (query.id === undefined && !query.name) return undefined;
		const index = await loadIndex();
		if (query.id !== undefined) {
			const byId = index.byId.get(query.id);
			if (byId) return byId;
		}
		if (query.name) {
			const key = normalizeRegistrarName(query.name);
			if (!key) return undefined;
			const byName = index.byName.get(key);
			if (byName && byName !== "ambiguous") return byName;
		}
		return undefined;
	};
}

/** Process-wide IANA registrar lookup, backed by IANA's official CSV. */
export const defaultIanaRegistrarLookup: IanaRegistrarLookup = createIanaRegistrarLookup(async () => {
	const text = await fetchText(
		IANA_REGISTRARS_CSV_URL,
		{ method: "GET", headers: { Accept: "text/csv, text/plain;q=0.9" } },
		{ timeoutMs: 15_000, attempts: 3, retryDelayMs: 1_000 },
	);
	if (!text) throw new Error(`IANA registrar registry ${IANA_REGISTRARS_CSV_URL} was not found.`);
	return text;
});
