"use client";

import type { ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Address } from "@/components/Address";
import { cn } from "@/lib/util/cn";

/**
 * Shared browser window chrome used by both the submission page (`SiteVisitBrowser`,
 * stepping through pages of a route or showing the live visit) and the campaign page
 * (`SiteBrowser`, stepping through sites of a campaign).
 */
export function BrowserFrame({
	id,
	url,
	bareAddress = false,
	monoAddress = false,
	navigation,
	barRight,
	viewportClassName,
	children,
	footer,
	strip,
	className,
}: {
	id?: string;
	url: string;
	bareAddress?: boolean;
	monoAddress?: boolean;
	navigation?: {
		onPrev: () => void;
		onNext: () => void;
		prevLabel: string;
		nextLabel: string;
		counter?: ReactNode;
	};
	barRight?: ReactNode;
	viewportClassName?: string;
	children: ReactNode;
	footer?: ReactNode;
	strip?: ReactNode;
	className?: string;
}) {
	return (
		<div id={id} className={cn("scroll-mt-6 overflow-hidden rounded-lg border bg-card shadow-sm", className)}>
			<div className="flex items-center gap-1.5 border-b bg-muted/60 px-3 py-2">
				<div className="mr-1 flex gap-1.5" aria-hidden>
					<span className="size-2.5 rounded-full bg-muted-foreground/30" />
					<span className="size-2.5 rounded-full bg-muted-foreground/30" />
					<span className="size-2.5 rounded-full bg-muted-foreground/30" />
				</div>
				{navigation ? (
					<>
						<button
							type="button"
							onClick={navigation.onPrev}
							aria-label={navigation.prevLabel}
							className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
						>
							<ChevronLeft className="size-4" />
						</button>
						<button
							type="button"
							onClick={navigation.onNext}
							aria-label={navigation.nextLabel}
							className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
						>
							<ChevronRight className="size-4" />
						</button>
					</>
				) : null}
				<div
					className={cn(
						"min-w-0 flex-1 truncate rounded-md bg-background px-2.5 py-1 text-xs",
						monoAddress && "font-mono",
					)}
					title={url}
				>
					<Address url={url} bare={bareAddress} />
				</div>
				{navigation?.counter ? (
					<span className="hidden shrink-0 pl-1 text-xs tabular-nums text-muted-foreground sm:inline">
						{navigation.counter}
					</span>
				) : null}
				{barRight}
			</div>
			<div className={cn("relative w-full", viewportClassName)}>{children}</div>
			{footer}
			{strip}
		</div>
	);
}
