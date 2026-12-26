import { formatMinutes } from "@/components/provider_stats/labels";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { LOW_DATA_THRESHOLD } from "@/lib/provider_stats/aggregate";
import type { SelectedGroup } from "@/lib/provider_stats/feedback/review";
import { groupLabel } from "./presentation";

type Period = SelectedGroup["periods"][number];
const label = { all: "All dates", before: "Before", after: "On or after" } as const;

function rate({ delivered, per100 }: Period) {
	if (!delivered) return "—";
	if (per100 === undefined) return "Too few";
	if (per100 > 0 && per100 < 0.1) return "<0.1";
	return String(Math.round(per100 * 10) / 10);
}

const share = (key: "requests" | "checked" | "removed") => (row: Period) =>
	row.delivered ? `${row[key]} of ${row.delivered}` : "—";

const measures: Array<[string, (period: Period) => string | number, siteOnly?: boolean]> = [
	["Asked for more", share("requests")],
	["Requests per 100 deliveries", rate],
	["Site checked", share("checked"), true],
	["Removal observed", share("removed"), true],
	["Median time to observed removal", (row) => row.removed && row.medianMinutes === undefined ? "Too few" : formatMinutes(row.medianMinutes), true],
	["False-positive withdrawals", (row) => row.delivered ? row.withdrawals : "—"],
	["Under 7 days old", (row) => row.waiting],
];

export function Pilot({ selected: { change, periods, group } }: { selected: SelectedGroup }) {
	return (
		<section className="min-w-0 space-y-3 rounded-xl border bg-background p-4">
			<div className="space-y-1">
				<h2 className="text-base font-semibold tracking-tight">{change ? "Pilot comparison" : "Delivery outcomes"}</h2>
				<p className="text-sm font-medium lg:hidden">{groupLabel(group)}</p>
				<p className="text-sm text-muted-foreground">
					{change ? `Split by first delivery at midnight UTC on ${change}.` : "Choose the date you changed the report to compare deliveries before and after it."}
				</p>
			</div>
			<Table className="text-xs tabular-nums [overflow-wrap:normal] sm:text-sm max-sm:[&_td]:px-1 max-sm:[&_th]:px-1">
				<caption className="sr-only">Results within seven days of first delivery</caption>
				<TableHeader>
					<TableRow>
						<TableHead scope="col">First 7 days</TableHead>
						{periods.map((row) => <TableHead key={row.period} scope="col" className="text-right">{label[row.period]}</TableHead>)}
					</TableRow>
				</TableHeader>
				<TableBody>
					{measures.filter(([, , siteOnly]) => !siteOnly || group.siteTarget).map(([title, value]) => (
						<TableRow key={title}>
							<th scope="row" className="p-2 text-left font-normal">{title}</th>
							{periods.map((row) => <TableCell key={row.period} className="text-right font-medium whitespace-nowrap">{value(row)}</TableCell>)}
						</TableRow>
					))}
				</TableBody>
			</Table>
			{!periods.some((row) => row.delivered) && <p className="text-sm font-medium">No deliveries have completed 7 days of follow-up yet.</p>}
			<p className="text-xs leading-relaxed text-muted-foreground">
				Only deliveries at least 7 days old enter the comparison. We hide rates for fewer than {LOW_DATA_THRESHOLD} distinct reports.{" "}
				{group.siteTarget
					? `Missing checks stay in the denominator. Medians need observed removals on at least ${LOW_DATA_THRESHOLD} reports.`
					: "Site checks do not apply to this target type."}
			</p>
			<p className="text-xs leading-relaxed text-muted-foreground">
				Case mix and check frequency can change. These observations cannot establish which provider acted or whether a pilot caused the change.
			</p>
		</section>
	);
}
