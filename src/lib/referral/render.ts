import { indicatorScope, SCOPE_LABEL } from "../campaign/display";
import type { DossierIndicator, DossierSite } from "./dossier";
import { germanDate, germanDateTime } from "./format";
import { indicatorDescription } from "./indicator_text";

export { germanDate, germanDateTime } from "./format";

export function describeIndicator(indicator: DossierIndicator): string {
	return indicatorDescription(indicator, "de");
}

/** Mark actual matches separately from evidence about one site and infrastructure context. */
export function indicatorLines(indicators: readonly DossierIndicator[]): string[] {
	return indicators
		.filter((indicator) => indicator.links || indicator.kind === "origin_ip")
		.map((indicator) => `- [${SCOPE_LABEL[indicatorScope(indicator)].de}] ${describeIndicator(indicator)}`);
}

/** What became of a takedown report, after "gemeldet am …". */
const STATUS_LABEL: Readonly<Record<string, string>> = {
	submitted: "eingegangen",
	action_taken: "Maßnahme vom Anbieter gemeldet",
	unknown_external_state: "Zustellung unklar",
	acknowledged: "vom Anbieter bestätigt",
	awaiting_provider_reply: "Antwort ausstehend",
	provider_rejected: "vom Anbieter abgelehnt",
	delivery_failed: "Zustellung fehlgeschlagen",
	failed: "fehlgeschlagen",
	no_route: "kein automatischer Meldeweg",
	needs_human: "ausstehend",
};

function reportLine(report: DossierSite["reports"][number]): string {
	const outcome = STATUS_LABEL[report.status] ?? report.status.replaceAll("_", " ");
	const ticket = report.confirmationId ? `, Ticket ${report.confirmationId}` : "";
	return report.reportedAt
		? `${report.provider}: gemeldet am ${germanDate(report.reportedAt)}, ${outcome}${ticket}`
		: `${report.provider}: ${outcome}${ticket}`;
}

export function siteLine(site: DossierSite, index: number): string {
	const registered = site.registeredAt ? `, registriert ${germanDate(site.registeredAt)}` : "";
	const registrar = site.registrar ? `, Registrar ${site.registrar}` : "";
	const reports = site.reports.length ? site.reports.map(reportLine).join("; ") : "noch keine Meldung";
	return `${index + 1}. ${site.url}\n   erfasst ${germanDateTime(site.firstSeenAt)}${registered}${registrar}\n   Sperrmeldungen: ${reports}`;
}
