import type { ReactNode } from "react";

import { cn } from "@/lib/util/cn";

/** Consistent page header across every operator route: optional breadcrumb, title, concise subtitle, right-aligned action. */
export function OperatorPageHeader({
	title,
	description,
	meta,
	action,
	breadcrumb,
}: {
	title: ReactNode;
	description?: ReactNode;
	meta?: ReactNode;
	action?: ReactNode;
	breadcrumb?: ReactNode;
}) {
	return (
		<div className="space-y-2">
			{breadcrumb}
			<div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
				<div className="min-w-0 space-y-1">
					<h1 className="flex flex-wrap items-center gap-2 text-2xl font-semibold tracking-tight text-foreground">
						{title}
					</h1>
					{description ? <p className="max-w-3xl text-sm text-muted-foreground">{description}</p> : null}
					{meta ? <div className="pt-0.5 text-xs text-muted-foreground">{meta}</div> : null}
				</div>
				{action ? <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div> : null}
			</div>
		</div>
	);
}

export type SegmentedOption<T extends string> = {
	value: T;
	label: string;
	count?: number;
	icon?: ReactNode;
};

/** Calm segmented filter control used in operator list toolbars. */
export function SegmentedFilter<T extends string>({
	value,
	onChange,
	options,
	ariaLabel,
	className,
}: {
	value: T;
	onChange: (next: T) => void;
	options: readonly SegmentedOption<T>[];
	ariaLabel?: string;
	className?: string;
}) {
	return (
		<div
			role="group"
			aria-label={ariaLabel}
			className={cn(
				"inline-flex max-w-full items-center gap-0.5 overflow-x-auto no-scrollbar rounded-lg border border-border/80 bg-muted/60 p-0.5",
				className,
			)}
		>
			{options.map((option) => {
				const active = option.value === value;
				return (
					<button
						key={option.value}
						type="button"
						aria-pressed={active}
						onClick={() => onChange(option.value)}
						className={cn(
							"inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
							active
								? "bg-background text-foreground shadow-2xs"
								: "text-muted-foreground hover:text-foreground",
						)}
					>
						{option.icon}
						<span>{option.label}</span>
						{option.count !== undefined ? (
							<span
								className={cn(
									"tabular-nums text-[11px]",
									active ? "text-muted-foreground" : "text-muted-foreground/75",
								)}
							>
								{option.count}
							</span>
						) : null}
					</button>
				);
			})}
		</div>
	);
}
