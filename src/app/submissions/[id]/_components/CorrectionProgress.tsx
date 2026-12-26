import type { CorrectionProgress } from "@/lib/abuse/retraction/progress";
import { formatUtcDateTime } from "@/lib/util/date_time";

function progressLabel({ status, resolution }: CorrectionProgress): string {
	switch (status) {
		case "canceled": return "Original report canceled before sending";
		case "sent": return "Correction sent";
		case "failed": return "Delivery failed";
		case "in_flight": return "Delivery unconfirmed";
		case "manual": return "Manual correction needed";
		case "resolved": return resolution === "filed" ? "Correction filed manually" : "Closed without sending";
	}
}

export function CorrectionProgressList({ corrections }: { corrections?: readonly CorrectionProgress[] }) {
	if (!corrections?.length) return null;
	return (
		<section className="rounded-lg border px-4 py-3" aria-labelledby="correction-progress">
			<h2 id="correction-progress" className="font-semibold">Provider corrections</h2>
			<p className="mt-1 text-sm text-muted-foreground">A sent correction asks the provider to disregard our report. Only the provider can confirm reinstatement.</p>
			<ul className="mt-2 divide-y text-sm">
				{corrections.map((item) => (
					<li className="grid gap-1 py-2 sm:grid-cols-2" key={item.routeId}>
						<div className="min-w-0 wrap-anywhere">
							<div className="font-medium">{item.provider}</div>
							<div className="text-muted-foreground">{item.target}</div>
						</div>
						<div className="sm:text-right">
							<div className={item.status === "failed" ? "text-destructive" : undefined}>{progressLabel(item)}</div>
							<time className="text-xs text-muted-foreground" dateTime={item.at}>{formatUtcDateTime(item.at)}</time>
						</div>
					</li>
				))}
			</ul>
		</section>
	);
}
