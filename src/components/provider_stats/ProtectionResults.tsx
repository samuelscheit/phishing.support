import { percent } from "@/lib/provider_stats/aggregate";
import { DAY_ONE_HOURS, DAY_SEVEN_HOURS, type ProtectionMetrics } from "@/lib/provider_stats/protection";
import type { WithdrawalMetrics } from "@/lib/provider_stats/repository";
import { formatPercent } from "./labels";

const observations: ReadonlyArray<[keyof ProtectionMetrics["dayOne"], string]> = [
	["removed", "Site removed or suspended"],
	["warnings", "CDN warning visible"],
	["disabled", "Data collection disabled"],
	["outages", "Sustained outage"],
	["harmful", "Harmful content confirmed"],
	["unknown", "Unknown or missing check"],
];

export function ProtectionResults({ protection, withdrawals }: { protection: ProtectionMetrics; withdrawals: WithdrawalMetrics }) {
	const { verified, incidents, unknown, dayOne, daySeven } = protection;
	return (
		<section className="space-y-5 border-y py-6" aria-labelledby="protection-title">
			<div className="grid gap-6 md:grid-cols-2 md:gap-10">
				<div className="space-y-3">
					<h2 id="protection-title" className="text-xl font-semibold tracking-tight">Verified protection at 24 hours and day 7</h2>
					<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 tabular-nums">
						<strong className="text-4xl font-semibold tracking-tight">{formatPercent(percent(verified, incidents))}</strong>
						<span className="text-sm">{incidents ? `${verified} of ${incidents} website incidents · ${unknown} unknown` : "No incidents have reached day 8 yet"}</span>
					</div>
					<p className="text-pretty text-sm text-muted-foreground">
						We count each confirmed website report once, including delivery failures. Both checks must show protection, with no confirmed return of harmful content between them.
						Missing or inconclusive checks stay in the total. These observations cannot establish continuous protection.
					</p>
					<p className="text-sm tabular-nums">{protection.recurrences} confirmed returns between checks · {protection.waiting} awaiting day 8</p>
				</div>
				<table className="w-full text-left text-sm tabular-nums">
					<caption className="caption-bottom pt-2 text-left text-xs text-muted-foreground">
						Latest observation {DAY_ONE_HOURS.join("–")} hours and {DAY_SEVEN_HOURS.join("–")} hours after the report.
					</caption>
					<thead className="text-xs text-muted-foreground">
						<tr><th scope="col" className="pb-2 font-medium">Observation</th><th scope="col" className="pb-2 text-right font-medium">Day 1</th><th scope="col" className="pb-2 text-right font-medium">Day 7</th></tr>
					</thead>
					<tbody>{observations.map(([key, label]) => (
						<tr key={key} className="border-t">
							<th scope="row" className="py-1.5 pr-2 font-normal">{label}</th>
							<td className="text-right">{dayOne[key]}</td><td className="text-right">{daySeven[key]}</td>
						</tr>
					))}</tbody>
				</table>
			</div>
			<div className="space-y-1 border-t pt-4 text-sm">
				<h3 className="font-medium">False-positive withdrawals per 1,000 externally delivered incidents</h3>
				<p className="text-muted-foreground">
					<strong className="text-base tabular-nums text-foreground">{withdrawals.perThousand ?? "—"}</strong>
					{" · "}{withdrawals.withdrawn} withdrawals across {withdrawals.delivered} primary website and email reports received by at least one provider. Multiple recipients count once. Duplicate merges are excluded.
				</p>
			</div>
		</section>
	);
}
