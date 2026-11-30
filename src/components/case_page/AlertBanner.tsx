"use client";

import type { ReactNode } from "react";
import { cn } from "@/lib/util/cn";

/**
 * Shared top banner for both case and campaign pages:
 * - `soft`: subtle destructive tint (e.g. campaign link on a case page, general campaign warning)
 * - `solid`: high-contrast red warning (e.g. visitor arrived via `#host` link)
 */
export function AlertBanner({
	tone = "soft",
	title,
	subtitle,
	action,
	lang,
	className,
}: {
	tone?: "soft" | "solid";
	title: ReactNode;
	subtitle?: ReactNode;
	action?: ReactNode;
	lang?: string;
	className?: string;
}) {
	const solid = tone === "solid";
	return (
		<section
			lang={lang}
			className={cn(
				"flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3",
				solid ? "bg-red-600 text-white" : "border border-destructive/30 bg-destructive/5",
				className,
			)}
		>
			<div className="min-w-0">
				<div className="flex items-start gap-2 text-sm font-semibold sm:text-base">{title}</div>
				{subtitle ? <p className={cn("text-xs", solid ? "text-white/85" : "text-muted-foreground")}>{subtitle}</p> : null}
			</div>
			{action}
		</section>
	);
}
