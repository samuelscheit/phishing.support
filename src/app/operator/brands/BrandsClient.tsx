"use client";

import { useMemo, useState } from "react";
import { ExternalLink, Pencil, Plus, Search } from "lucide-react";

import { SearchInput } from "@/components/SearchInput";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { BrandChannel } from "@/lib/brand_report/schema";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { ErrorLine, useOperatorAction } from "../DraftedMail";
import { OperatorPageHeader, SegmentedFilter } from "../OperatorUI";

type OwnerView = {
	id: string;
	name: string;
	domains: string[];
	domainPattern: string | null;
	channel: BrandChannel;
	confidence: string;
	source: string;
	quote: string;
	checkedAt: string;
	addedBy: string;
	transferBasis: string | null;
	enabled: boolean;
};

export type BrandDirectoryView = {
	owners: OwnerView[];
	changes: Array<{ id: string; ownerId: string; actor: string; reason: string; createdAt: string }>;
	discoveries: Array<{ domain: string; brandName: string; status: string; checkedAt: string; nextAttemptAt?: string; rejection?: string }>;
};

type BrandFilter = "all" | "active" | "disabled" | "no_channel";

const DISCOVERY_STATUS: Record<string, string> = {
	none: "names no channel",
	rejected: "candidates failed verification",
	failed: "search failed",
};

/** The form's fields, as text. */
type Draft = {
	id: string;
	name: string;
	domains: string;
	domainPattern: string;
	channelKind: BrandChannel["kind"];
	channelValue: string;
	maxUrls: string;
	confidence: string;
	source: string;
	quote: string;
	transferBasis: string;
};

const EMPTY: Draft = {
	id: "",
	name: "",
	domains: "",
	domainPattern: "",
	channelKind: "email",
	channelValue: "",
	maxUrls: "",
	confidence: "verified",
	source: "",
	quote: "",
	transferBasis: "",
};

function draftOf(owner: OwnerView): Draft {
	return {
		id: owner.id,
		name: owner.name,
		domains: owner.domains.join(", "),
		domainPattern: owner.domainPattern ?? "",
		channelKind: owner.channel.kind,
		channelValue: owner.channel.kind === "email" ? owner.channel.address : owner.channel.kind === "form" ? owner.channel.url : owner.channel.advice,
		maxUrls: owner.channel.kind === "form" && owner.channel.maxUrls ? String(owner.channel.maxUrls) : "",
		confidence: owner.confidence,
		source: owner.source,
		quote: owner.quote,
		transferBasis: owner.transferBasis ?? "",
	};
}

function entryOf(draft: Draft, enabled: boolean) {
	const value = draft.channelValue.trim();
	return {
		id: draft.id.trim(),
		name: draft.name,
		domains: draft.domains.split(/[\s,]+/).filter(Boolean),
		domainPattern: draft.domainPattern.trim() || null,
		channel: draft.channelKind === "email"
			? { kind: "email", address: value }
			: draft.channelKind === "form"
				? { kind: "form", url: value, ...(Number(draft.maxUrls) > 0 ? { maxUrls: Number(draft.maxUrls) } : {}) }
				: { kind: "none", advice: value },
		confidence: draft.confidence,
		source: draft.source.trim(),
		quote: draft.quote,
		checkedAt: new Date().toISOString(),
		transferBasis: draft.transferBasis || null,
		enabled,
	};
}

function channelText(channel: BrandChannel) {
	if (channel.kind === "email") return <span className="block truncate font-mono text-xs text-foreground/90" title={channel.address}>{channel.address}</span>;
	if (channel.kind === "form") {
		return (
			<a href={channel.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-primary hover:underline">
				Web form<ExternalLink className="size-3" />
			</a>
		);
	}
	return <span className="text-xs text-muted-foreground">No channel: {channel.advice}</span>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
	return <div className="min-w-0 space-y-1"><Label className="text-xs text-muted-foreground">{label}</Label>{children}</div>;
}

/** Add or edit one entry; the source page and its verbatim quote are required, as for discovery. */
function EntryForm({ initial, enabled, onDone }: { initial: Draft; enabled: boolean; onDone: () => void }) {
	const [draft, setDraft] = useState(initial);
	const { busy, error, run } = useOperatorAction();
	const set = (key: keyof Draft) => (event: { target: { value: string } }) => setDraft({ ...draft, [key]: event.target.value });
	const editing = initial.id !== "";
	return (
		<form
			className="grid min-w-0 gap-3 rounded-xl border bg-background p-4 shadow-2xs md:grid-cols-2"
			onSubmit={async (event) => {
				event.preventDefault();
				if (await run("/api/operator/brands", { entry: entryOf(draft, enabled), create: !editing, reason: editing ? "edited by the operator" : "added by the operator" })) onDone();
			}}
		>
			<Field label="ID (slug)"><Input value={draft.id} onChange={set("id")} disabled={editing} placeholder="kleine-bank" required /></Field>
			<Field label="Name, as the mail greets it"><Input value={draft.name} onChange={set("name")} placeholder="Kleine Bank" required /></Field>
			<Field label="Official domains (registrable, comma-separated)"><Input value={draft.domains} onChange={set("domains")} placeholder="kleine-bank.de, kleine-bank.com" required /></Field>
			<Field label="Group pattern over member domains (optional, ^…$)"><Input value={draft.domainPattern} onChange={set("domainPattern")} className="font-mono" placeholder="^sparkasse-[a-z0-9-]+\.de$" /></Field>
			<Field label="Channel">
				<select value={draft.channelKind} onChange={set("channelKind")} className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm">
					<option value="email">Email</option>
					<option value="form">Web form (filed by hand)</option>
					<option value="none">None published</option>
				</select>
			</Field>
			<Field label={draft.channelKind === "email" ? "Address" : draft.channelKind === "form" ? "Form URL" : "What to do instead"}><Input value={draft.channelValue} onChange={set("channelValue")} required /></Field>
			{draft.channelKind === "form" && <Field label="URLs the form takes at once (optional)"><Input type="number" min={1} value={draft.maxUrls} onChange={set("maxUrls")} /></Field>}
			<Field label="Confidence">
				<select value={draft.confidence} onChange={set("confidence")} className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm">
					<option value="verified">verified on the brand&apos;s own page</option>
					<option value="reported">reported only</option>
				</select>
			</Field>
			<Field label="Transfer basis (GDPR Chapter V)">
				<select value={draft.transferBasis} onChange={set("transferBasis")} className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm">
					<option value="">unknown</option>
					<option value="eu">EU/EEA</option>
					<option value="adequacy">adequacy decision</option>
					<option value="dpf">EU-US Data Privacy Framework</option>
					<option value="49_1_d">Art. 49(1)(d)</option>
				</select>
			</Field>
			<Field label="Source page (https)"><Input value={draft.source} onChange={set("source")} placeholder="https://www.kleine-bank.de/sicherheit" required /></Field>
			<div className="md:col-span-2"><Field label="The page's own words naming the channel, verbatim"><Textarea value={draft.quote} onChange={set("quote")} rows={2} required /></Field></div>
			<div className="flex flex-wrap items-center gap-2 md:col-span-2">
				<Button type="submit" size="sm" disabled={busy}>{editing ? "Save" : "Add brand"}</Button>
				<Button type="button" size="sm" variant="ghost" onClick={onDone}>Cancel</Button>
				<ErrorLine error={error} />
			</div>
		</form>
	);
}

function OwnerRow({ owner, changes }: { owner: OwnerView; changes: BrandDirectoryView["changes"] }) {
	const [editing, setEditing] = useState(false);
	const { busy, error, run } = useOperatorAction();
	const own = changes.filter((change) => change.ownerId === owner.id);
	return (
		<div className="min-w-0 space-y-3 px-4 py-3.5">
			<div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
				<div className="min-w-0 space-y-1">
					<div className="flex flex-wrap items-center gap-2 text-sm font-medium">
						<span className="text-foreground">{owner.name}</span>
						<span className="font-mono text-xs font-normal text-muted-foreground">{owner.id}</span>
						<Badge
							variant="outline"
							className={owner.confidence === "verified" ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-amber-200 bg-amber-50 text-amber-900"}
						>
							{owner.confidence}
						</Badge>
						{!owner.enabled && (
							<Badge variant="outline" className="border-red-200 bg-red-50 text-red-700">
								disabled
							</Badge>
						)}
					</div>
					<div className="min-w-0">{channelText(owner.channel)}</div>
					<p className="min-w-0 break-words text-xs text-muted-foreground">
						{owner.domains.join(", ")}
						{owner.domainPattern ? ` · pattern ${owner.domainPattern}` : ""}
						{` · added by ${owner.addedBy} · checked ${formatUtcDateTime(owner.checkedAt)}`}
						{owner.transferBasis ? ` · transfer ${owner.transferBasis}` : ""}
					</p>
					<p className="min-w-0 break-words text-xs italic text-muted-foreground">
						“{owner.quote}”{" "}
						<a href={owner.source} target="_blank" rel="noreferrer" className="not-italic text-primary underline-offset-4 hover:underline">
							source
						</a>
					</p>
				</div>
				<div className="flex shrink-0 items-center gap-1.5">
					<Button size="sm" variant="ghost" className="h-8 px-2.5 text-xs" onClick={() => setEditing(!editing)}>
						<Pencil className="size-3.5" />Edit
					</Button>
					<Button
						size="sm"
						variant="outline"
						className="h-8 px-2.5 text-xs"
						disabled={busy}
						onClick={() => run(`/api/operator/brands/${owner.id}`, { enabled: !owner.enabled })}
					>
						{owner.enabled ? "Disable" : "Enable"}
					</Button>
				</div>
			</div>
			<ErrorLine error={error} />
			{editing && <EntryForm initial={draftOf(owner)} enabled={owner.enabled} onDone={() => setEditing(false)} />}
			{own.length > 0 && (
				<details className="text-xs text-muted-foreground">
					<summary className="cursor-pointer hover:text-foreground">History ({own.length})</summary>
					<ul className="mt-1.5 space-y-0.5 pl-2">
						{own.map((change) => (
							<li key={change.id}>{formatUtcDateTime(change.createdAt)} · {change.actor}: {change.reason}</li>
						))}
					</ul>
				</details>
			)}
		</div>
	);
}

function DiscoveryRow({ discovery }: { discovery: BrandDirectoryView["discoveries"][number] }) {
	const { busy, error, run } = useOperatorAction();
	return (
		<li className="min-w-0 space-y-1 px-4 py-3">
			<div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
				<span className="min-w-0 break-words text-sm font-medium">
					{discovery.brandName}{" "}
					<span className="font-mono text-xs font-normal text-muted-foreground">{discovery.domain}</span>
				</span>
				<Button
					size="sm"
					variant="ghost"
					className="h-7 shrink-0 px-2 text-xs"
					disabled={busy}
					onClick={() => run("/api/operator/brands/discover", { domain: discovery.domain })}
				>
					<Search className="size-3.5" />Search again
				</Button>
			</div>
			<p className="text-xs text-muted-foreground">
				{DISCOVERY_STATUS[discovery.status] ?? discovery.status} · {formatUtcDateTime(discovery.checkedAt)}
				{discovery.nextAttemptAt ? ` · next retry ${formatUtcDateTime(discovery.nextAttemptAt)}` : ""}
			</p>
			{discovery.rejection && <p className="min-w-0 break-words text-xs text-muted-foreground">{discovery.rejection}</p>}
			<ErrorLine error={error} />
		</li>
	);
}

export function BrandsClient({ view }: { view: BrandDirectoryView }) {
	const [adding, setAdding] = useState(false);
	const [filter, setFilter] = useState<BrandFilter>("all");
	const [search, setSearch] = useState("");
	const query = search.trim().toLowerCase();

	const sortedOwners = useMemo(() => [...view.owners].sort((a, b) => a.name.localeCompare(b.name)), [view.owners]);
	const activeCount = useMemo(() => sortedOwners.filter((o) => o.enabled).length, [sortedOwners]);
	const disabledCount = sortedOwners.length - activeCount;

	const filteredOwners = useMemo(() => {
		if (filter === "no_channel") return [];
		return sortedOwners.filter((owner) => {
			if (filter === "active" && !owner.enabled) return false;
			if (filter === "disabled" && owner.enabled) return false;
			if (!query) return true;
			const channelStr =
				owner.channel.kind === "email"
					? owner.channel.address
					: owner.channel.kind === "form"
						? owner.channel.url
						: owner.channel.advice;
			return [owner.name, owner.id, ...owner.domains, owner.domainPattern ?? "", channelStr, owner.quote].some((field) =>
				field.toLowerCase().includes(query),
			);
		});
	}, [sortedOwners, filter, query]);

	const filteredDiscoveries = useMemo(() => {
		if (filter === "active" || filter === "disabled") return [];
		return view.discoveries.filter((d) => {
			if (!query) return true;
			return [d.brandName, d.domain, d.status, d.rejection ?? ""].some((field) => field.toLowerCase().includes(query));
		});
	}, [view.discoveries, filter, query]);

	return (
		<div className="min-w-0 space-y-5">
			<OperatorPageHeader
				title="Brand directory"
				description="Verified reporting channels for impersonated brands. Campaigns notify matching brands automatically at most once per week."
				action={
					<Button size="sm" onClick={() => setAdding(true)} disabled={adding}>
						<Plus className="size-3.5" />Add brand
					</Button>
				}
			/>

			{adding && <EntryForm initial={EMPTY} enabled onDone={() => setAdding(false)} />}

			<div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
				<SegmentedFilter
					value={filter}
					onChange={setFilter}
					ariaLabel="Filter brands"
					options={[
						{ value: "all", label: "All", count: sortedOwners.length },
						{ value: "active", label: "Active", count: activeCount },
						{ value: "disabled", label: "Disabled", count: disabledCount },
						{ value: "no_channel", label: "No channel", count: view.discoveries.length },
					]}
				/>
				<SearchInput
					value={search}
					onChange={setSearch}
					placeholder="Search brand, domain, email, quote…"
					ariaLabel="Search brand directory"
					shortcut
					className="w-full sm:w-80"
				/>
			</div>

			{filter !== "no_channel" && (
				<Card className="min-w-0 overflow-hidden shadow-2xs">
					<CardHeader className="border-b bg-muted/20 p-4 py-3">
						<CardTitle className="text-sm font-semibold">
							Directory entries <span className="font-normal text-muted-foreground">({filteredOwners.length})</span>
						</CardTitle>
					</CardHeader>
					<CardContent className="divide-y p-0">
						{filteredOwners.length > 0 ? (
							filteredOwners.map((owner) => <OwnerRow key={owner.id} owner={owner} changes={view.changes} />)
						) : (
							<p className="px-4 py-8 text-center text-sm text-muted-foreground">
								{query ? `No brands match “${search.trim()}”.` : "No brands in this view."}
							</p>
						)}
					</CardContent>
				</Card>
			)}

			{(filter === "all" || filter === "no_channel") && (
				<Card className="min-w-0 overflow-hidden shadow-2xs">
					<CardHeader className="border-b bg-muted/20 p-4 py-3">
						<CardTitle className="text-sm font-semibold">
							Brands without a verified channel{" "}
							<span className="font-normal text-muted-foreground">({filteredDiscoveries.length})</span>
						</CardTitle>
						<CardDescription className="text-xs">
							Impersonated brands where automated discovery could not verify an official reporting channel.
						</CardDescription>
					</CardHeader>
					<CardContent className="p-0">
						{filteredDiscoveries.length ? (
							<ul className="divide-y">
								{filteredDiscoveries.map((discovery) => (
									<DiscoveryRow key={discovery.domain} discovery={discovery} />
								))}
							</ul>
						) : (
							<p className="px-4 py-8 text-center text-sm text-muted-foreground">
								{query ? `No unverified brands match “${search.trim()}”.` : "None."}
							</p>
						)}
					</CardContent>
				</Card>
			)}
		</div>
	);
}
