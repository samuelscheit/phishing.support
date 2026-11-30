"use client";

import type { ReactNode } from "react";
import { cn } from "@/lib/util/cn";

export type TakedownSegment = {
	key: string;
	count: number;
	label: string;
	dotClassName: string;
};

/**
 * Shared takedown progress card used on both `/campaigns/[id]` (condensed across
 * all sites in the campaign) and `/submissions/[id]` (across the submission's
 * report routes).
 */
export function TakedownProgressCard({
	title,
	subtitle,
	segments,
	reportsLabel,
	onShowReports,
	footer,
}: {
	title: string;
	subtitle: ReactNode;
	segments: TakedownSegment[];
	reportsLabel?: string;
	onShowReports?: () => void;
	footer?: ReactNode;
}) {
	const nonZero = segments.filter((s) => s.count > 0);
	return (
		<section className="rounded-lg border bg-card p-4">
			<div className="flex items-baseline justify-between gap-2">
				<p className="text-sm font-semibold">{title}</p>
				{reportsLabel && onShowReports ? (
					<button type="button" onClick={onShowReports} className="shrink-0 whitespace-nowrap text-xs font-medium text-primary hover:underline">
						{reportsLabel} →
					</button>
				) : null}
			</div>
			<p className="mt-0.5 text-xs text-muted-foreground">{subtitle}</p>
			{nonZero.length > 0 ? (
				<>
					<div className="mt-3 flex h-2.5 gap-0.5 overflow-hidden rounded-full bg-muted" aria-hidden>
						{nonZero.map((part) => (
							<span key={part.key} className={part.dotClassName} style={{ flexGrow: part.count }} />
						))}
					</div>
					<ul className="mt-2 grid grid-cols-3 gap-2 text-xs">
						{nonZero.map((part) => (
							<li key={part.key}>
								<span className="block text-lg font-semibold leading-tight tabular-nums">{part.count}</span>
								<span className="flex items-start gap-1 text-muted-foreground">
									<span className={cn("mt-1 size-2 shrink-0 rounded-full", part.dotClassName)} />
									{part.label}
								</span>
							</li>
						))}
					</ul>
				</>
			) : null}
			{footer}
		</section>
	);
}
