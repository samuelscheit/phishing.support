import {
	isSameOrSubdomain,
	levenshteinDistance,
	normalizeHost,
	normalizeTextToken,
	splitDomainParts,
} from "./domain";

export type RegulatorVertical = "gambling" | "financial";

export interface RegulatorDefinition {
	readonly id: string;
	readonly canonicalName: string;
	readonly vertical: RegulatorVertical;
	readonly aliases: readonly string[];
	readonly officialHosts: readonly string[];
	readonly validatorSubdomainPrefixes: readonly string[];
}

export const KNOWN_REGULATORS: readonly RegulatorDefinition[] = [
	{
		id: "curacao_cga",
		canonicalName: "Curaçao Gaming Authority (CGA/GCB)",
		vertical: "gambling",
		aliases: [
			"curacao gaming authority",
			"curacao gaming control board",
			"gaming control board curacao",
			"gaming control board",
			"government of curacao",
			"curacao gcb",
			"curacao cga",
			"curacao egaming",
			"curacao e gaming",
			"cga",
			"gcb",
			"curacao",
		],
		officialHosts: [
			"cert.cga.cw",
			"cert.gcb.cw",
			"portal.cga.cw",
			"cga.cw",
			"gcb.cw",
			"gamingcontrolcuracao.org",
		],
		validatorSubdomainPrefixes: ["cert", "portal", "validator", "verify"],
	},
	{
		id: "certria",
		canonicalName: "Certria / XNext",
		vertical: "gambling",
		aliases: ["xnext certria", "certria xnext", "certria", "xnext"],
		officialHosts: ["certria.com"],
		validatorSubdomainPrefixes: ["validator", "cert", "verify"],
	},
	{
		id: "antillephone",
		canonicalName: "Antillephone N.V.",
		vertical: "gambling",
		aliases: ["antillephone n v", "antillephone nv", "antillephone", "8048 jaz"],
		officialHosts: ["validator.antillephone.com", "antillephone.com"],
		validatorSubdomainPrefixes: ["validator", "cert", "verify"],
	},
	{
		id: "gaming_curacao",
		canonicalName: "Gaming Curaçao",
		vertical: "gambling",
		aliases: ["gaming curacao", "gc gaming curacao", "365 jaz"],
		officialHosts: ["licensing.gaming-curacao.com", "gaming-curacao.com"],
		validatorSubdomainPrefixes: ["licensing", "validator", "cert"],
	},
	{
		id: "mga",
		canonicalName: "Malta Gaming Authority (MGA)",
		vertical: "gambling",
		aliases: ["malta gaming authority", "malta gaming", "mga"],
		officialHosts: ["authorisation.mga.org.mt", "mga.org.mt"],
		validatorSubdomainPrefixes: ["authorisation", "authorization", "verification", "verify"],
	},
	{
		id: "ukgc",
		canonicalName: "UK Gambling Commission (UKGC)",
		vertical: "gambling",
		aliases: [
			"united kingdom gambling commission",
			"great britain gambling commission",
			"uk gambling commission",
			"gambling commission",
			"ukgc",
		],
		officialHosts: ["gamblingcommission.gov.uk", "registers.gamblingcommission.gov.uk"],
		validatorSubdomainPrefixes: ["registers", "register", "publicregister"],
	},
	{
		id: "anjouan",
		canonicalName: "Anjouan Gaming",
		vertical: "gambling",
		aliases: [
			"anjouan offshore finance authority",
			"anjouan gaming board",
			"anjouan gaming",
			"anjouan",
		],
		officialHosts: ["anjouangaming.com"],
		validatorSubdomainPrefixes: ["cert", "validator", "verify", "licensing"],
	},
	{
		id: "fca",
		canonicalName: "Financial Conduct Authority (FCA)",
		vertical: "financial",
		aliases: ["financial conduct authority", "uk fca", "fca"],
		officialHosts: ["register.fca.org.uk", "fca.org.uk"],
		validatorSubdomainPrefixes: ["register", "registers", "verify"],
	},
	{
		id: "finra",
		canonicalName: "FINRA",
		vertical: "financial",
		aliases: ["financial industry regulatory authority", "brokercheck", "finra"],
		officialHosts: ["brokercheck.finra.org", "finra.org"],
		validatorSubdomainPrefixes: ["brokercheck", "register", "verify"],
	},
	{
		id: "bafin",
		canonicalName: "BaFin",
		vertical: "financial",
		aliases: [
			"bundesanstalt fur finanzdienstleistungsaufsicht",
			"federal financial supervisory authority",
			"bafin",
		],
		officialHosts: ["portal.bafin.de", "bafin.de"],
		validatorSubdomainPrefixes: ["portal", "register", "verify"],
	},
];

interface AliasEntry {
	alias: string;
	pattern: RegExp;
	regulator: RegulatorDefinition;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SORTED_ALIAS_ENTRIES: readonly AliasEntry[] = KNOWN_REGULATORS.flatMap((regulator) =>
	regulator.aliases.map((rawAlias) => {
		const alias = normalizeTextToken(rawAlias);
		return {
			alias,
			pattern: new RegExp(`(?:^| )${escapeRegExp(alias)}(?:$| )`),
			regulator,
		};
	}),
).sort((a, b) => b.alias.length - a.alias.length);

/** Matches a regulator name or claim text against curated aliases (longest alias wins). */
export function matchRegulatorByName(name: string | undefined): RegulatorDefinition | undefined {
	if (!name) return undefined;
	const normalized = normalizeTextToken(name);
	if (!normalized) return undefined;
	for (const entry of SORTED_ALIAS_ENTRIES) {
		if (entry.pattern.test(normalized)) {
			return entry.regulator;
		}
	}
	return undefined;
}

/** Returns the regulator definition if `host` is an official host (or subdomain of one), else undefined. */
export function findOfficialRegulatorForHost(host: string): RegulatorDefinition | undefined {
	const normalized = normalizeHost(host);
	if (!normalized) return undefined;
	for (const regulator of KNOWN_REGULATORS) {
		if (regulator.officialHosts.some((official) => isSameOrSubdomain(normalized, official))) {
			return regulator;
		}
	}
	return undefined;
}

/** Returns whether `host` is an official host (or subdomain) of the given regulator. */
export function isOfficialHostForRegulator(host: string, regulator: RegulatorDefinition): boolean {
	return regulator.officialHosts.some((official) => isSameOrSubdomain(host, official));
}

function hasValidatorSubdomain(subdomain: string, prefixes: readonly string[]): boolean {
	if (!subdomain) return false;
	const labels = subdomain.split(".");
	return labels.some((label) =>
		prefixes.some((prefix) => label === prefix || label.startsWith(`${prefix}-`) || label.startsWith(`${prefix}_`)),
	);
}

export interface LookalikeRegulatorMatch {
	regulator: RegulatorDefinition;
	matchedOfficialHost: string;
	reason: "tld_swap" | "sld_typosquat";
	hasValidatorSubdomain: boolean;
}

/**
 * Detects lookalike/typosquatted regulator verification hosts even when the regulator name
 * is missing or generic (e.g. `cert.gcb.tw` vs `cert.gcb.cw`, `validator-xcm.certria.net`
 * vs `certria.com`). Conservative by design to prevent false positives on unrelated domains.
 */
export function detectLookalikeRegulatorHost(claimedHost: string): LookalikeRegulatorMatch | undefined {
	const normalized = normalizeHost(claimedHost);
	if (!normalized) return undefined;
	if (findOfficialRegulatorForHost(normalized)) return undefined;

	const claimedParts = splitDomainParts(normalized);
	if (!claimedParts) return undefined;

	for (const regulator of KNOWN_REGULATORS) {
		const validatorSubMatch = hasValidatorSubdomain(claimedParts.subdomain, regulator.validatorSubdomainPrefixes);

		for (const officialHost of regulator.officialHosts) {
			const officialParts = splitDomainParts(officialHost);
			if (!officialParts) continue;

			// Case 1: Same SLD on a different TLD / public suffix.
			// Short SLDs (<= 4 chars like gcb/cga/mga/fca) require a validator subdomain
			// (e.g. cert.gcb.tw, authorisation.mga.com) to avoid matching unrelated short domains.
			if (claimedParts.sld === officialParts.sld && claimedParts.publicSuffix !== officialParts.publicSuffix) {
				if (officialParts.sld.length >= 5 || validatorSubMatch) {
					return {
						regulator,
						matchedOfficialHost: officialHost,
						reason: "tld_swap",
						hasValidatorSubdomain: validatorSubMatch,
					};
				}
			}

			// Case 2: SLD typosquat.
			// Without a validator subdomain, distance <= 2 is only allowed on very long,
			// distinctive regulator SLDs (>= 10 chars like antillephone/anjouangaming);
			// medium SLDs (7-9 chars like certria) allow at most distance === 1 without a
			// validator subdomain so unrelated brands (e.g. celtra.com) never false-positive.
			// With a validator subdomain (e.g. validator.certr1a.com), allow distance <= 2
			// on >= 7 chars or distance === 1 on >= 4 chars.
			const distance = levenshteinDistance(claimedParts.sld, officialParts.sld);
			if (distance >= 1) {
				const maxDistance = validatorSubMatch
					? (officialParts.sld.length >= 7 ? 2 : officialParts.sld.length >= 4 ? 1 : 0)
					: (officialParts.sld.length >= 10 ? 2 : officialParts.sld.length >= 7 ? 1 : 0);
				if (maxDistance > 0 && distance <= maxDistance) {
					return {
						regulator,
						matchedOfficialHost: officialHost,
						reason: "sld_typosquat",
						hasValidatorSubdomain: validatorSubMatch,
					};
				}
			}
		}
	}

	return undefined;
}
