import type { ProviderRole } from "../provider_stats/role";
import type { RouteBucket } from "../submissions/report_view";
import { TAKEN_DOWN_STATES, type SiteCheckState } from "./schema";

import type { SiteObservation } from "./observations";

type Action = { role: ProviderRole; bucket: RouteBucket; at?: Date | string };
type Observation = Omit<SiteObservation, "checkedAt"> & { checkedAt: Date | string };

/** Ordered by what a visitor can conclude from the evidence, independently of replies. */
export const protectionLabel = {
	taken_down: "Taken down",
	warning: "CDN warning visible",
	disabled: "Data collection disabled",
	outage: "Sustained outage",
	partial: "Partially protected",
	replaced: "No threat found on the replacement page",
	recurrence: "Harmful content confirmed again",
	blocklisted: "Blocklisted",
	responding: "Site responded",
	pending: "Provider acted · awaiting verification",
	reported: "Report in progress",
	problem: "Report failed",
	none: "Not reported yet",
};
export type SiteProtection = keyof typeof protectionLabel;

/** A provider warning or a lasting outage protects differently from a host removing the site. */
export function observedProtection(state: SiteCheckState): "taken_down" | "warning" | "disabled" | "outage" | undefined {
	if (!TAKEN_DOWN_STATES.includes(state)) return undefined;
	if (state === "cdn_blocked") return "warning";
	if (state === "backend_down") return "disabled";
	if (state === "persistently_unreachable") return "outage";
	return "taken_down";
}

export function siteTakedown(reports: readonly Action[], latestCheck?: Observation | null): SiteProtection {
	const protection = latestCheck && observedProtection(latestCheck.state);
	if (protection) return protection;
	if (latestCheck?.content === "replaced") return "replaced";
	const acted = reports.filter((report) => report.bucket === "action_taken");
	if (acted.some((report) => report.role === "blocklist")) return "blocklisted";
	if (acted.some((report) => !latestCheck || (report.at && new Date(report.at) > new Date(latestCheck.checkedAt)))) return "pending";
	if (latestCheck?.state === "online" || latestCheck?.state === "redirected") return "responding";
	if (acted.length) return "pending";
	if (reports.some((report) => report.bucket !== "not_sent")) return "reported";
	return reports.length ? "problem" : "none";
}
