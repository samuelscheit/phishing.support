"use client";

import { useState } from "react";
import { Check, ChevronDown, CircleHelp, ExternalLink } from "lucide-react";
import type { PublicCampaignVisitor } from "@/lib/campaign/public_view";
import type { Locale } from "@/lib/i18n/locale";
import { cn } from "@/lib/util/cn";
import type { Basis } from "./copy";
import { exposureChoices, guidanceFor, HELP, type Action, type Exposure } from "./guidance";

function Steps({ actions }: { actions: Action[] }) {
	return (
		<ol className="list-decimal space-y-2 pl-5 text-pretty text-sm marker:text-muted-foreground">
			{actions.map(({ text, url }) => (
				<li key={text} className="pl-1">
					{url ? (
						<a href={url} target="_blank" rel="noreferrer" className="text-primary underline underline-offset-2">
							{text} <ExternalLink aria-hidden className="inline size-3.5" />
						</a>
					) : text}
				</li>
			))}
		</ol>
	);
}

type HelpProps = { visitor: PublicCampaignVisitor; basis: Basis; locale: Locale; brandsTold?: readonly string[] };

/** Offer immediate help near the receipt without pushing the evidence out of view. */
export function CaseHelp({ locale, ...props }: HelpProps) {
	return (
		<details lang={locale} className="group min-w-0 rounded-lg border bg-card text-sm">
			<summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 rounded-lg px-4 py-3 font-medium focus-visible:outline-2 focus-visible:outline-primary [&::-webkit-details-marker]:hidden">
				<CircleHelp aria-hidden className="size-4 shrink-0 text-muted-foreground" />
				<span className="flex-1">{locale === "de" ? "Schon geklickt? Hier gibt es Hilfe" : "Already clicked? Get help"}</span>
				<ChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" />
			</summary>
			<WhatToDo locale={locale} {...props} inset />
		</details>
	);
}

/** Selections are local to this view and never become case evidence. */
export function WhatToDo({ visitor, basis, locale, brandsTold = [], inset }: HelpProps & { inset?: boolean }) {
	const copy = HELP[locale];
	const [picked, setPicked] = useState<Exposure[]>([]);
	const { now, today, account } = guidanceFor(locale, visitor, basis, picked);
	return (
		<section id="what-to-do" lang={locale} className={cn("@container scroll-mt-6 p-4", inset ? "border-t" : "rounded-lg border bg-card")}>
			<h2 className="text-sm font-semibold">{copy.title}</h2>
			<p className="mt-1 text-sm text-muted-foreground">{copy.hint}</p>
			<div className="mt-3 grid grid-cols-2 gap-2 text-sm @lg:grid-cols-3" role="group" aria-label={copy.title}>
				{exposureChoices(visitor).map((kind) => {
					const selected = picked.includes(kind);
					return (
						<button
							key={kind}
							type="button"
							aria-pressed={selected}
							onClick={() => setPicked((current) => current.includes(kind) ? current.filter((value) => value !== kind) : [...current, kind])}
							className={cn("flex min-h-11 items-center gap-2 rounded-md border p-2 text-left wrap-anywhere transition-colors focus-visible:outline-2 focus-visible:outline-ring", selected ? "border-primary bg-primary/5 font-medium" : "hover:bg-muted")}
						>
							<span aria-hidden className={cn("flex size-4 shrink-0 items-center justify-center rounded border", selected ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground")}>
								{selected && <Check className="size-3" />}
							</span>
							{copy.choice[kind]}
						</button>
					);
				})}
			</div>
			<div aria-live="polite">
				{now.length > 0 && (
					<section aria-label={copy.now} className="mt-4 space-y-3 border-t pt-4">
						<h3 className="text-sm font-semibold">{copy.now}</h3>
						<Steps actions={now} />
						{today.length > 0 && <><h3 className="text-sm font-semibold">{copy.today}</h3><Steps actions={today} /></>}
						{account && brandsTold.length > 0 && <p className="text-sm text-muted-foreground">{copy.told(brandsTold)}</p>}
					</section>
				)}
			</div>
		</section>
	);
}
