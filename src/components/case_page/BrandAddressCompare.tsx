"use client";

import { Address } from "@/components/Address";

const LABEL = "text-[11px] font-medium uppercase tracking-wide text-muted-foreground";

/**
 * Side-by-side (stacked) comparison of the real brand address vs the fake
 * phishing address, shared by both campaign and submission verdict panels.
 */
export function BrandAddressCompare({
	heading,
	realLabel,
	fakeLabel,
	realUrl,
	fakeUrl,
	rule,
}: {
	heading: string;
	realLabel: string;
	fakeLabel: string;
	realUrl: string;
	fakeUrl: string;
	rule?: string;
}) {
	return (
		<>
			<p className={`${LABEL} mt-3`}>{heading}</p>
			{/* A long fake address wraps anywhere rather than widen the page. */}
			<dl className="mt-1 space-y-1 text-xs [&_dd]:min-w-0 [&_dd]:break-all [&_dd_*]:whitespace-normal [&_dt]:w-16 [&_dt]:shrink-0 [&_dt]:font-semibold">
				<div className="flex items-baseline gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 dark:border-emerald-900/60 dark:bg-emerald-950/40">
					<dt className="text-emerald-800 dark:text-emerald-300">{realLabel}</dt>
					<dd><Address url={realUrl} /></dd>
				</div>
				<div className="flex items-baseline gap-2 rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 dark:border-red-900/60 dark:bg-red-950/40">
					<dt className="text-red-800 dark:text-red-300">{fakeLabel}</dt>
					<dd><Address url={fakeUrl} /></dd>
				</div>
			</dl>
			{rule ? <p className="mt-1.5 text-pretty text-xs text-muted-foreground">{rule}</p> : null}
		</>
	);
}
