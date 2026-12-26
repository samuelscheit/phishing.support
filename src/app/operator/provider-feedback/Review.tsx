import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { FeedbackReview } from "@/lib/provider_stats/feedback/review";
import { utcDate } from "@/lib/util/date_time";
import { OperatorPageHeader } from "../OperatorUI";
import { Cases } from "./Cases";
import { Pilot } from "./Pilot";
import { Topics } from "./Topics";
import { feedbackPath, groupLabel, selectClass } from "./presentation";

type Props = { review: FeedbackReview; now: Date };

function Filters({ review: { groups, selected }, now }: Props) {
	return (
		<form method="get" action={feedbackPath} className="flex flex-col gap-3 rounded-xl border bg-background p-4 sm:flex-row sm:items-end">
			<label className="grid min-w-0 flex-1 gap-1.5 text-sm font-medium">
				Provider and comparable deliveries
				<select name="group" defaultValue={selected?.group.id ?? ""} className={selectClass}>
					{!selected && <option value="" disabled>Choose a group</option>}
					{groups.map((group) => (
						<option key={group.id} value={group.id}>
							{groupLabel(group)} · {group.requests} of {group.deliveries} asked for more
						</option>
					))}
				</select>
			</label>
			<label className="grid min-w-0 gap-1.5 text-sm font-medium">
				Change date (UTC, optional)
				<Input name="change" type="date" defaultValue={selected?.change} max={utcDate(now)} className="min-w-0 font-normal" />
			</label>
			<Button type="submit">Review</Button>
		</form>
	);
}

export function Review({ review, now }: Props) {
	const { groups, selected } = review;
	return (
		<div className="min-w-0 space-y-5">
			<OperatorPageHeader
				title="Provider feedback"
				description="Review what providers asked for, what we sent and what independent site checks found."
			/>
			{groups.length ? <Filters review={review} now={now} /> : (
				<p className="rounded-xl border border-dashed bg-background px-4 py-12 text-center text-sm text-muted-foreground">
					No delivered reports to review yet. Pending, bounced and failed deliveries are excluded.
				</p>
			)}
			{groups.length > 0 && !selected && <p role="alert">This group is no longer available. Choose another group to continue.</p>}
			{selected?.invalidChange && <p role="alert" className="text-sm text-destructive">Enter a valid change date up to today. Showing all deliveries together.</p>}
			{selected && (
				<div className="grid gap-4 lg:grid-cols-2">
					<Pilot selected={selected} />
					<Topics selected={selected} />
				</div>
			)}
			{selected && <Cases selected={selected} />}
		</div>
	);
}
