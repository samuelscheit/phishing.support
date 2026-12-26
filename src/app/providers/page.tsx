import type { Metadata } from "next";
import Link from "next/link";

import { OutcomeBar } from "@/components/provider_stats/charts";
import { ProtectionResults } from "@/components/provider_stats/ProtectionResults";
import { PERSISTENT_UNREACHABLE_CHECKS, PERSISTENT_UNREACHABLE_MS } from "@/lib/liveness/layer";
import { HOUR_MS } from "@/lib/util/date_time";
import { ProviderAvatar } from "@/components/reports/ProviderAvatar";
import { formatMinutes, formatPercent, ROLE_MEASURE, ROLE_TITLE, VERDICT_FILL, VERDICT_LABEL } from "@/components/provider_stats/labels";
import { Figure, PageShell } from "@/components/provider_stats/PageShell";
import { LAYER_OF_ROLE, LOW_DATA_THRESHOLD, percent, type ProviderStats } from "@/lib/provider_stats/aggregate";
import { PROVIDER_VERDICTS } from "@/lib/provider_stats/route_outcome";
import { getProviderOverview, type RoleOverview } from "@/lib/provider_stats/views";
import { cn } from "@/lib/util/cn";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
	title: "How providers respond to phishing reports",
	description: "Every phishing report Phishing Support sent, by registrar, hosting provider, CDN and blocklist: who answered, who acknowledged or rejected, how fast, and whether the site actually went down.",
	alternates: { canonical: "/providers" },
};

const SORTS = {
	reports: { label: "Reports", value: (stats: ProviderStats) => stats.delivered },
	takedown: { label: "Matching layer", value: (stats: ProviderStats) => LAYER_OF_ROLE[stats.role] ? percent(stats.takenDown, stats.checked) ?? -1 : -1 },
	acted: { label: "Acted", value: (stats: ProviderStats) => percent(stats.verdicts.action_taken, stats.delivered) ?? -1 },
	acknowledged: { label: "Acknowledged", value: (stats: ProviderStats) => percent(stats.verdicts.acknowledged, stats.delivered) ?? -1 },
	reply: { label: "Fastest reply", value: (stats: ProviderStats) => -(stats.replyMinutes.median ?? Number.MAX_SAFE_INTEGER) },
} as const;
type Sort = keyof typeof SORTS;

function sortOf(value: string | string[] | undefined): Sort {
	return typeof value === "string" && value in SORTS ? (value as Sort) : "reports";
}

function ranked(providers: readonly ProviderStats[], sort: Sort): ProviderStats[] {
	return [...providers].sort((a, b) => SORTS[sort].value(b) - SORTS[sort].value(a) || b.delivered - a.delivered);
}

function Rate({ part, whole, title }: { part: number; whole: number; title?: string }) {
	const share = percent(part, whole);
	return <span title={title ?? `${part} of ${whole}`} className={cn("tabular-nums", share === undefined && "text-muted-foreground")}>{formatPercent(share)}</span>;
}

function ProviderTable({ providers, icons }: { providers: readonly ProviderStats[]; icons: Record<string, string> }) {
	const layer = providers[0] && LAYER_OF_ROLE[providers[0].role];
	return (
		<div className="overflow-x-auto rounded-xl border">
			<table className="w-full min-w-[64rem] text-sm">
				<thead className="bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground [&_th]:whitespace-nowrap">
					<tr>
						<th className="w-64 min-w-48 px-4 py-2.5 font-medium">Provider</th>
						<th className="px-3 py-2.5 text-right font-medium" title="Reports the provider received">Reports</th>
						<th className="w-48 px-3 py-2.5 font-medium">Answers</th>
						<th className="px-3 py-2.5 text-right font-medium" title="Said it acted: suspended the domain, blocklisted or restricted the site">Acted</th>
						<th className="px-3 py-2.5 text-right font-medium" title="Confirmed receipt or is investigating, without saying it acted">Acknowledged</th>
						<th className="px-3 py-2.5 text-right font-medium" title="Declined, or its abuse mailbox is not monitored">Rejected</th>
						{layer && <>
							<th className="px-3 py-2.5 text-right font-medium" title="Independent observation matching this role after delivery">Matching layer</th>
							<th className="px-3 py-2.5 text-right font-medium" title="Median time from delivery to observation">Time to match</th>
						</>}
						<th className="px-3 py-2.5 text-right font-medium" title="Median time from report to the first answer, automatic receipts included">First reply</th>
						<th className="px-4 py-2.5 text-right font-medium" title="Follow-ups we sent, and refusals they turned around">Follow-ups</th>
					</tr>
				</thead>
				<tbody className="divide-y">
					{providers.map((stats) => (
						<tr key={stats.organisation.slug} className="hover:bg-muted/30">
							<td className="px-4 py-2.5 [overflow-wrap:anywhere]">
								<div className="flex items-center gap-2.5">
									<ProviderAvatar name={stats.organisation.name} icon={icons[stats.organisation.slug] ?? null} />
									<div className="min-w-0">
										<Link href={`/providers/${stats.organisation.slug}`} className="font-medium text-foreground hover:underline">{stats.organisation.name}</Link>
										{stats.notDelivered ? <span className="ml-2 whitespace-nowrap text-xs text-muted-foreground">+{stats.notDelivered} undelivered{stats.verdicts.bounced ? ` (${stats.verdicts.bounced} bounced)` : ""}</span> : null}
									</div>
								</div>
							</td>
							<td className="px-3 py-2.5 text-right tabular-nums">{stats.delivered}</td>
							<td className="px-3 py-2.5"><OutcomeBar stats={stats} /></td>
							<td className="px-3 py-2.5 text-right"><Rate part={stats.verdicts.action_taken} whole={stats.delivered} /></td>
							<td className="px-3 py-2.5 text-right"><Rate part={stats.verdicts.acknowledged} whole={stats.delivered} /></td>
							<td className="px-3 py-2.5 text-right"><Rate part={stats.verdicts.rejected + stats.verdicts.not_monitored} whole={stats.delivered} title={`${stats.verdicts.rejected} rejected, ${stats.verdicts.not_monitored} unmonitored mailbox`} /></td>
							{layer && <>
								<td className="px-3 py-2.5 text-right"><Rate part={stats.takenDown} whole={stats.checked} /></td>
								<td className="px-3 py-2.5 text-right tabular-nums">{formatMinutes(stats.takedownMinutes.median)}</td>
							</>}
							<td className="px-3 py-2.5 text-right tabular-nums">{formatMinutes(stats.replyMinutes.median)}</td>
							<td className="px-4 py-2.5 text-right tabular-nums">{stats.followUps}{stats.overturned ? <span className="text-emerald-700" title="Refusals turned into acknowledgement by a follow-up"> · {stats.overturned}↺</span> : null}</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

function providersHref(sort: Sort, showAll: boolean): string {
	const params = new URLSearchParams();
	if (sort !== "reports") params.set("sort", sort);
	if (showAll) params.set("all", "1");
	const query = params.toString();
	return query ? `/providers?${query}` : "/providers";
}

function RoleSection({ entry, sort, showAll, icons }: { entry: RoleOverview; sort: Sort; showAll: boolean; icons: Record<string, string> }) {
	const { total } = entry;
	const providers = ranked(entry.providers, sort);
	const main = providers.filter((stats) => stats.delivered >= LOW_DATA_THRESHOLD);
	const few = providers.filter((stats) => stats.delivered < LOW_DATA_THRESHOLD);
	const expandFew = showAll || !main.length;
	return (
		<section id={entry.role} className="scroll-mt-6 space-y-4">
			<div className="max-w-3xl space-y-1">
				<h2 className="text-xl font-semibold tracking-tight">{ROLE_TITLE[entry.role]}</h2>
				<p className="text-pretty text-sm text-muted-foreground">{ROLE_MEASURE[entry.role]}</p>
				<p className="pt-1 text-sm">
					{total.delivered} reports · <Rate part={total.verdicts.action_taken} whole={total.delivered} /> acted · <Rate part={total.verdicts.acknowledged} whole={total.delivered} /> acknowledged
					{LAYER_OF_ROLE[total.role] && <> · <Rate part={total.takenDown} whole={total.checked} /> matching layer</>} · median reply {formatMinutes(total.replyMinutes.median)}
				</p>
			</div>
			{main.length ? <ProviderTable providers={main} icons={icons} /> : null}
			{few.length ? (
				expandFew ? (
					<div className="rounded-xl border border-dashed">
						<div className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm text-muted-foreground">
							<span>▾ {few.length} {few.length === 1 ? "provider" : "providers"} with fewer than {LOW_DATA_THRESHOLD} reports: too few for their rates to say much</span>
							{main.length ? <Link href={`${providersHref(sort, false)}#${entry.role}`} scroll={false} className="whitespace-nowrap text-foreground hover:underline">Hide</Link> : null}
						</div>
						<div className="p-2 pt-0"><ProviderTable providers={few} icons={icons} /></div>
					</div>
				) : (
					<div className="rounded-xl border border-dashed px-4 py-2.5 text-sm text-muted-foreground">
						<Link href={`${providersHref(sort, true)}#${entry.role}`} scroll={false} className="hover:text-foreground">
							▸ Show {few.length} {few.length === 1 ? "provider" : "providers"} with fewer than {LOW_DATA_THRESHOLD} reports (too few for their rates to say much)
						</Link>
					</div>
				)
			) : null}
		</section>
	);
}

export default async function ProvidersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
	const params = await searchParams;
	const sort = sortOf(params.sort);
	const showAll = params.all === "1";
	const overview = await getProviderOverview();
	return (
		<PageShell current="/providers">
			<header className="space-y-6">
				<div className="max-w-3xl space-y-3">
					<h1 className="text-balance text-3xl font-bold tracking-tight sm:text-4xl">How providers respond to phishing reports</h1>
					<p className="text-pretty text-lg text-muted-foreground">
						Every report Phishing Support sent, grouped by the company that received it and the part it plays for the site. What they answered, how fast, and whether the site then actually went down.
					</p>
				</div>
				<ProtectionResults protection={overview.protection} withdrawals={overview.withdrawals} />
				<div className="grid grid-cols-2 gap-6 sm:grid-cols-4">
					<Figure value={overview.reports} label="reports" />
					<Figure value={overview.providers} label="providers contacted" />
					<Figure value={overview.sitesChecked} label={overview.sitesChecked === 1 ? "site checked" : "sites checked"} />
					<Figure value={overview.sitesDown} label="removed at last check" />
				</div>
				<div className="flex flex-wrap items-center justify-between gap-4">
					<nav className="flex flex-wrap gap-2 text-sm" aria-label="Roles">
						{overview.roles.map((entry) => <a key={entry.role} href={`#${entry.role}`} className="rounded-full border px-3 py-1 hover:bg-muted">{ROLE_TITLE[entry.role]} <span className="text-muted-foreground">{entry.providers.length}</span></a>)}
					</nav>
					<div className="flex flex-wrap items-center gap-1 text-sm">
						<span className="mr-1 text-muted-foreground">Sort</span>
						{(Object.keys(SORTS) as Sort[]).map((key) => <Link key={key} href={providersHref(key, showAll)} scroll={false} className={cn("whitespace-nowrap rounded-md px-2.5 py-1", key === sort ? "bg-foreground text-background" : "hover:bg-muted")}>{SORTS[key].label}</Link>)}
					</div>
				</div>
				<ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
					{PROVIDER_VERDICTS.map((verdict) => <li key={verdict} className="inline-flex items-center gap-1.5"><span className={cn("size-2 rounded-full", VERDICT_FILL[verdict])} />{VERDICT_LABEL[verdict]}</li>)}
				</ul>
			</header>

			{overview.roles.map((entry) => <RoleSection key={entry.role} entry={entry} sort={sort} showAll={showAll} icons={overview.icons} />)}

			<Methodology />
		</PageShell>
	);
}

/** The clocks and their accuracy, stated where the numbers are. */
function Methodology() {
	return (
		<section id="method" className="max-w-3xl space-y-3 border-t pt-8 text-sm text-muted-foreground">
			<h2 className="text-base font-semibold text-foreground">How this is measured</h2>
			<ul className="list-disc space-y-1.5 pl-5">
				<li><span className="text-foreground">Reports</span> count deliveries to each provider. Failed submissions and final bounces are excluded. A successful resend counts once, from the time of the successful attempt.</li>
				<li><span className="text-foreground">Acted</span> records the provider’s statement. <span className="text-foreground">Acknowledged</span> means the provider confirmed receipt or an investigation. The latest decisive answer counts. A changed decision after follow-up is marked ↺.</li>
				<li><span className="text-foreground">First reply</span> includes automatic receipts. We time status updates from a provider’s portal when we first read them.</li>
				<li>Checks are scheduled after 1, 6 and 24 hours, then after 3, 7, 14 and 30 days. An outage alone counts as sustained after {PERSISTENT_UNREACHABLE_CHECKS} consecutive checks over at least {PERSISTENT_UNREACHABLE_MS / HOUR_MS} hours. A response alone cannot establish that harmful content returned.</li>
				<li><span className="text-foreground">Matching layer</span> counts checks that first showed a domain hold, host suspension or CDN warning after delivery to the corresponding provider. Timing alone cannot establish which provider acted. A site already protected or never checked after delivery contributes no rate.</li>
				<li><span className="text-foreground">Time to match</span> runs to the first qualifying observation. The actual change could have happened earlier. We omit durations when the first check was more than two hours late and no earlier check confirmed a response.</li>
			</ul>
		</section>
	);
}
