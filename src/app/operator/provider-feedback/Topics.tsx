import { ChevronRight } from "lucide-react";

import type { SelectedGroup } from "@/lib/provider_stats/feedback/review";
import { plural } from "@/lib/util/values";
import { casesHref, topicLabel } from "./presentation";

export function Topics({ selected }: { selected: SelectedGroup }) {
	const { group, topics } = selected;
	return (
		<section className="min-w-0 space-y-3 rounded-xl border bg-background p-4">
			<div className="space-y-1">
				<h2 className="text-base font-semibold tracking-tight">What providers asked for</h2>
				<p className="text-sm text-muted-foreground">
					Across all dates, {group.requests} of {plural(group.deliveries, "delivery", "deliveries")} prompted a request for more information.
				</p>
			</div>
			{topics.length > 0 && (
				<>
					<ul className="divide-y border-y">
						{topics.map(({ topic, reports, deliveries }) => (
							<li key={topic}>
								<a href={casesHref(selected, { show: topic, period: "all" })} className="flex items-center gap-2 rounded-md px-1 py-3 text-sm hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring">
									<span className="flex flex-1 flex-wrap items-center gap-1.5 font-medium">
										{topicLabel[topic]}
										{reports > 1 && topic !== "other" && <span className="rounded-md bg-secondary px-1.5 py-0.5 text-xs">Recurring</span>}
										{selected.change && (
											<span className="basis-full text-xs font-normal tabular-nums text-muted-foreground">
												First week{selected.periods.map((row) =>
													` · ${row.delivered ? `${row.topicRequests[topic] ?? 0} of ${row.delivered}` : "no data"} ${row.period}`
												)}
											</span>
										)}
									</span>
									<span className="text-right text-xs tabular-nums text-muted-foreground">
										{plural(reports, "report", "reports")}
										{deliveries !== reports && <span className="block">{deliveries} deliveries</span>}
									</span>
									<ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
								</a>
							</li>
						))}
					</ul>
					<p className="text-xs leading-relaxed text-muted-foreground">
						Keyword matches are clues. Check the correspondence before changing a report. A topic can appear once per delivery, and a request can mention several topics.
					</p>
				</>
			)}
			{group.withdrawals > 0 && (
				<a href={casesHref(selected, { show: "withdrawn", period: "all" })} className="inline-flex items-center gap-1 text-sm font-medium underline underline-offset-4">
					{plural(group.withdrawals, "false-positive withdrawal", "false-positive withdrawals")} across all dates
					<ChevronRight className="size-4" aria-hidden />
				</a>
			)}
			<details className="space-y-2 border-t pt-3 text-sm text-muted-foreground">
				<summary className="cursor-pointer font-medium text-foreground">How to read this review</summary>
				<p>One delivery per provider route counts, even after a resend. A bounce alone never counts. Repeated questions count once, including copies received by different channels on that route.</p>
				<p>Only replies classified as asking for more enter the request count. Missing or misclassified replies can change the results. File labels describe recorded attachments. We cannot tell what the provider reviewed.</p>
				{group.siteTarget && (
					<p>Timing runs from delivery to the first observed host suspension, domain hold or domain removal. CDN warnings, outages and provider statements alone do not count as removals. The actual change may have happened earlier.</p>
				)}
				<p>False positives require a recorded withdrawal after delivery. Each withdrawn report counts once in a period. A canceled draft or a duplicate merge does not count.</p>
			</details>
		</section>
	);
}
