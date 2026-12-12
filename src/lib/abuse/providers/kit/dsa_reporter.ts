import { ProviderSubmissionNeedsHumanError } from "../submission_contracts";

/**
 * The person a Digital Services Act notice names (Art. 16(2)(c) DSA: the
 * notifier's name and email). Platforms' DSA forms take only EU residents'
 * notices, by country name (Discord) or ISO code (X).
 */
export type DsaReporter = { name: string; country: string; countryCode: string };

/** EU member states by the English name the forms list, with their ISO 3166-1 codes. */
const EU_COUNTRY_CODES: Readonly<Record<string, string>> = {
	Austria: "AT", Belgium: "BE", Bulgaria: "BG", Croatia: "HR", Cyprus: "CY", Czechia: "CZ", Denmark: "DK", Estonia: "EE", Finland: "FI",
	France: "FR", Germany: "DE", Greece: "GR", Hungary: "HU", Ireland: "IE", Italy: "IT", Latvia: "LV", Lithuania: "LT", Luxembourg: "LU",
	Malta: "MT", Netherlands: "NL", Poland: "PL", Portugal: "PT", Romania: "RO", Slovakia: "SK", Slovenia: "SI", Spain: "ES", Sweden: "SE",
};

/** `DSA_REPORTER_NAME` and `DSA_REPORTER_COUNTRY` (an EU member state's English name), or undefined while either is missing or invalid. */
export function dsaReporter(environment: Readonly<Record<string, string | undefined>> = process.env): DsaReporter | undefined {
	const name = environment.DSA_REPORTER_NAME?.trim();
	const country = environment.DSA_REPORTER_COUNTRY?.trim();
	const countryCode = country && Object.hasOwn(EU_COUNTRY_CODES, country) ? EU_COUNTRY_CODES[country] : undefined;
	return name && country && countryCode ? { name, country, countryCode } : undefined;
}

/** Why a notice without its reporter waits for a person, who sets the environment. */
export function dsaReporterMissing(provider: string): ProviderSubmissionNeedsHumanError {
	return new ProviderSubmissionNeedsHumanError(`${provider}'s DSA form needs the reporter's legal name and EU country: set DSA_REPORTER_NAME and DSA_REPORTER_COUNTRY (an EU member state's English name, e.g. "Germany").`);
}
