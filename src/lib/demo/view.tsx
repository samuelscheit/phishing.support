import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext, SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { useState } from "react";
import { ArrowRight, ClipboardCheck, Globe, Mail } from "lucide-react";

import { DraftEditor } from "@/app/operator/DraftedMail";
import { SubmissionPageClient } from "@/app/submissions/[id]/SubmissionPageClient";
import { SubmissionsList } from "@/components/SubmissionsList";
import { Button } from "@/components/ui/button";
import { postJson } from "../http/client";
import type { SubmissionDetail } from "../submissions/details";
import type { DraftedMailView } from "../abuse/approval/drafted_mail";
import type { WebsiteReceipt } from "../submissions/website";

type DemoState = {
	emailId: string;
	websiteId: string;
	recovered: boolean;
	suspended: boolean;
	draft: DraftedMailView | null;
	decision?: string;
};

export type DemoPage = {
	path: string;
	lang: "en" | "de";
	state: DemoState;
	submission?: SubmissionDetail;
	receipt?: WebsiteReceipt;
};

/** The same Next contexts as our isolated UI fixtures. All navigation stays on this runner. */
function navigate(href: string, replace = false) {
	const url = new URL(href, location.href);
	if (url.origin !== location.origin) return;
	if (replace) location.replace(url);
	else location.assign(url);
}

const router: AppRouterInstance = {
	bfcacheId: "demo",
	back: () => history.back(),
	forward: () => history.forward(),
	refresh: () => location.reload(),
	prefetch: () => {},
	push: (href) => navigate(href),
	replace: (href) => navigate(href, true),
};

function Walkthrough({ state }: { state: DemoState }) {
	const steps = [
		{ Icon: Mail, href: `/submissions/${state.emailId}`, title: "Recover an email report",
			description: state.recovered ? "Compare the retained analysis, report and reply." : "Replay the sample after an interrupted save. The case keeps its ID." },
		{ Icon: Globe, href: `/submissions/${state.websiteId}`, title: "Check the linked website",
			description: state.suspended ? "Inspect the recorded suspension and the host’s earlier reply." : "The host says it acted. Compare that reply with the next recorded check." },
		{ Icon: ClipboardCheck, href: "/operator/approvals", title: "Review a draft",
			description: "Open two tabs to try a conflicting edit. Approvals stay in this local session." },
	];
	return (
		<main className="container mx-auto space-y-10 px-4 py-10">
			<section className="mx-auto max-w-2xl space-y-3">
				<h1 className="text-2xl font-semibold tracking-tight">Follow a sample parcel report</h1>
				<p className="text-sm text-muted-foreground">These cases, messages and checks are synthetic. Restart the demo to reset them.</p>
				<ol className="divide-y rounded-xl border">
					{steps.map(({ Icon, href, title, description }) => (
						<li key={href}>
							<a className="flex items-center gap-4 p-4 hover:bg-muted/60" href={href}>
								<Icon className="size-5 shrink-0 text-primary" aria-hidden />
								<span className="flex-1 text-sm">
									<strong className="block font-medium">{title}</strong>
									<span className="text-muted-foreground">{description}</span>
								</span>
								<ArrowRight className="size-4 shrink-0" aria-hidden />
							</a>
						</li>
					))}
				</ol>
			</section>
			<SubmissionsList />
		</main>
	);
}

function Operator({ state }: { state: DemoState }) {
	return (
		<main className="mx-auto max-w-2xl space-y-5 px-4 py-8">
			<h1 className="text-2xl font-semibold tracking-tight">Review a draft</h1>
			<a href={`/submissions/${state.websiteId}`} className="text-sm text-primary underline">Open the website case</a>
			{state.draft ? (
				<section className="space-y-4 rounded-xl border p-5">
					<h2 className="font-medium">To {state.draft.recipientLabel} ({state.draft.recipient})</h2>
					<p className="text-sm">Try saving different edits in two tabs. Even if you confirm “Send”, the message stays in this temporary database.</p>
					<DraftEditor mail={state.draft} />
				</section>
			) : (
				<p role="status">{state.decision === "discarded" ? "Draft discarded." : "Approved and queued locally."} No mail was sent.</p>
			)}
		</main>
	);
}

function Case({ submission, state, lang, receipt }: DemoPage & { submission: SubmissionDetail }) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const email = submission.kind === "email";
	const replay = async () => {
		setBusy(true);
		const result = await postJson(email ? "/demo/replay" : "/demo/suspension");
		if (result.ok) location.reload();
		else {
			setBusy(false);
			setError(result.error);
		}
	};
	return (
		<main>
			<div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 pt-6 text-sm">
				<p>{email
					? state.recovered ? "Recovered. Replaying this email again keeps the same case and correspondence." : "The report was saved just before a simulated restart. Replay the same email to recover it."
					: state.suspended ? "The latest recorded check found a suspension page." : "The host says it acted, but the site still responded. Replay the later check."}</p>
				{(email || !state.suspended) && <Button onClick={replay} disabled={busy}>{email ? "Replay email" : "Replay suspension"}</Button>}
				{error && <span role="alert">{error}</span>}
			</div>
			<SubmissionPageClient id={String(submission.id)} initialSubmission={submission} locale={lang} receipt={receipt} />
		</main>
	);
}

export function DemoView(page: DemoPage) {
	const { path, state, submission, lang } = page;
	const search = new URLSearchParams({ lang });
	if (page.receipt) search.set("receipt", page.receipt.id);
	return (
		<AppRouterContext.Provider value={router}>
			<PathnameContext.Provider value={path}>
				<SearchParamsContext.Provider value={search}>
					<header className="border-b border-amber-300 bg-amber-50 text-amber-950">
						<div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
							<div><strong>Local demo</strong> · Synthetic cases · Delivery disabled</div>
							<nav className="flex gap-4 underline underline-offset-4" aria-label="Demo">
								<a href="/">Walkthrough</a>
								<a href="/operator/approvals">Operator</a>
							</nav>
						</div>
					</header>
					{submission ? <Case {...page} submission={submission} /> : path === "/" ? <Walkthrough state={state} /> : <Operator state={state} />}
				</SearchParamsContext.Provider>
			</PathnameContext.Provider>
		</AppRouterContext.Provider>
	);
}
