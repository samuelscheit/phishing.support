import type { SiteCheckState } from "@/lib/liveness/schema";
import type { ProviderRole } from "@/lib/provider_stats/role";
import type { RouteVerdict } from "@/lib/provider_stats/route_outcome";

export const ROLE_TITLE: Record<ProviderRole, string> = {
	registrar: "Registrars",
	host: "Hosting providers",
	cdn: "CDNs and proxies",
	blocklist: "Blocklists",
	email: "Email services",
	platform: "Platforms",
	authority: "Authorities",
	brand: "Brand owners",
	other: "Other contacts",
};

export const ROLE_LABEL: Record<ProviderRole, string> = {
	registrar: "registrar",
	host: "hosting",
	cdn: "CDN",
	blocklist: "blocklist",
	email: "email service",
	platform: "platform",
	authority: "authority",
	brand: "brand owner",
	other: "other",
};

/** Only explicit infrastructure observations can be matched to a role. */
export const ROLE_MEASURE: Record<ProviderRole, string> = {
	registrar: "A registry hold observed after delivery is a match. A parked or missing domain alone gives no attribution.",
	host: "A suspension page from the host after delivery is a match. A timeout or missing page alone gives no attribution.",
	cdn: "A CDN warning observed in front of the site after delivery is a match. The original page may still exist.",
	blocklist: "Blocklists warn browsers and mail filters. We measure their replies separately from changes at a website.",
	email: "Mail services can investigate the account that sent a phishing message.",
	platform: "Platforms can act on the accounts named in a report.",
	authority: "Authorities receive criminal complaints or escalated reports.",
	brand: "Impersonated brands receive campaign reports for their own investigations.",
	other: "These contacts have no confirmed role in the site’s infrastructure.",
};

export const VERDICT_LABEL: Record<RouteVerdict, string> = {
	action_taken: "Acted",
	acknowledged: "Acknowledged",
	rejected: "Rejected",
	not_monitored: "Mailbox not monitored",
	needs_more_information: "Asked for more",
	no_decision: "Answered, no decision",
	no_reply: "No reply",
	bounced: "Bounced",
	not_delivered: "Not filed",
	pending: "Being delivered",
};

/** Fill colours of the outcome bar, from good to bad. */
export const VERDICT_FILL: Record<RouteVerdict, string> = {
	action_taken: "bg-emerald-600",
	acknowledged: "bg-emerald-300",
	no_decision: "bg-sky-400",
	needs_more_information: "bg-amber-400",
	no_reply: "bg-slate-300",
	rejected: "bg-red-500",
	not_monitored: "bg-rose-300",
	bounced: "bg-zinc-600",
	not_delivered: "bg-slate-100",
	pending: "bg-slate-100",
};

export const VERDICT_BADGE: Record<RouteVerdict, string> = {
	action_taken: "border-emerald-300 bg-emerald-100 text-emerald-900",
	acknowledged: "border-emerald-200 bg-emerald-50 text-emerald-800",
	no_decision: "border-sky-200 bg-sky-50 text-sky-800",
	needs_more_information: "border-amber-200 bg-amber-50 text-amber-800",
	no_reply: "border-slate-200 bg-slate-50 text-slate-700",
	rejected: "border-red-200 bg-red-50 text-red-800",
	not_monitored: "border-rose-200 bg-rose-50 text-rose-800",
	bounced: "border-zinc-300 bg-zinc-100 text-zinc-800",
	not_delivered: "border-dashed border-slate-300 bg-background text-slate-500",
	pending: "border-dashed border-amber-300 bg-background text-amber-700",
};

export const SITE_STATE_LABEL: Record<SiteCheckState, string> = {
	online: "Online",
	redirected: "Redirects elsewhere",
	unreachable: "Not answering",
	persistently_unreachable: "Not answering for days",
	removed: "Page removed",
	host_suspended: "Suspended by host",
	cdn_blocked: "Behind CDN warning",
	parked: "Parked",
	domain_suspended: "Domain on hold",
	domain_gone: "Domain deleted",
	backend_down: "Data drop down",
};

/** A duration in minutes, short: "45 min", "5 h", "3.5 d". */
export function formatMinutes(minutes: number | undefined): string {
	if (minutes === undefined) return "—";
	if (minutes < 60) return `${minutes} min`;
	if (minutes < 48 * 60) return `${Math.round(minutes / 6) / 10} h`.replace(".0 h", " h");
	return `${Math.round(minutes / 144) / 10} d`.replace(".0 d", " d");
}

/** A share as "42 %", or a dash without a base. */
export function formatPercent(value: number | undefined): string {
	return value === undefined ? "—" : `${value} %`;
}

