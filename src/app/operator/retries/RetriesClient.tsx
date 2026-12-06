"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Globe, Mail } from "lucide-react";

import { SearchInput } from "@/components/SearchInput";
import { SubmissionStatus } from "@/components/SubmissionStatus";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { CaseState as CaseStateData, RetryHistoryEntry } from "@/lib/submissions/retry_history";
import { formatUtcDateTime } from "@/lib/util/date_time";
import { WEBSITE_FINDING_LABELS } from "@/lib/website/types";
import { OperatorPageHeader, SegmentedFilter } from "../OperatorUI";

export type SerializedRetryHistoryEntry = Omit<RetryHistoryEntry, "retriedAt"> & { retriedAt: string };

type TriggerFilter = "all" | "manual" | "automatic";

function CaseState({ state }: { state: CaseStateData }) {
	return (
		<div className="min-w-0 space-y-1">
			<SubmissionStatus status={state.status} reportedAs={state.reportedAs} />
			{state.finding ? <p className="text-xs font-medium">{WEBSITE_FINDING_LABELS[state.finding]}</p> : null}
			{state.info ? <p className="line-clamp-3 break-words text-xs text-muted-foreground" title={state.info}>{state.info}</p> : null}
		</div>
	);
}

export function RetriesClient({ retries }: { retries: SerializedRetryHistoryEntry[] }) {
	const [trigger, setTrigger] = useState<TriggerFilter>("all");
	const [search, setSearch] = useState("");
	const query = search.trim().toLowerCase();

	const uniqueCases = useMemo(() => new Set(retries.map((r) => r.submissionId)).size, [retries]);
	const automaticCount = useMemo(() => retries.filter((r) => r.trigger === "automatic").length, [retries]);
	const manualCount = retries.length - automaticCount;

	const filtered = useMemo(() => {
		return retries.filter((retry) => {
			if (trigger !== "all" && retry.trigger !== trigger) return false;
			if (!query) return true;
			return [
				retry.submissionId,
				retry.target,
				retry.trigger,
				retry.before.status,
				retry.before.finding ? WEBSITE_FINDING_LABELS[retry.before.finding] : "",
				retry.before.info ?? "",
				retry.now.status,
				retry.now.finding ? WEBSITE_FINDING_LABELS[retry.now.finding] : "",
				retry.now.info ?? "",
			].some((field) => field.toLowerCase().includes(query));
		});
	}, [retries, trigger, query]);

	return (
		<div className="min-w-0 space-y-5">
			<OperatorPageHeader
				title="Retried cases"
				description="Failed or unreported cases that were re-analyzed, newest first, showing state before and after."
				meta={
					retries.length > 0
						? `${retries.length} ${retries.length === 1 ? "retry" : "retries"} across ${uniqueCases} ${uniqueCases === 1 ? "case" : "cases"}`
						: undefined
				}
			/>

			{retries.length === 0 ? (
				<div className="rounded-xl border border-dashed bg-background py-12 text-center text-sm text-muted-foreground">
					No cases have been re-analyzed yet.
				</div>
			) : (
				<>
					<div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
						<SegmentedFilter
							value={trigger}
							onChange={setTrigger}
							ariaLabel="Filter retried cases by trigger"
							options={[
								{ value: "all", label: "All", count: retries.length },
								{ value: "manual", label: "Manual", count: manualCount },
								{ value: "automatic", label: "Automatic", count: automaticCount },
							]}
						/>
						<SearchInput
							value={search}
							onChange={setSearch}
							placeholder="Search case ID, URL, status, finding…"
							ariaLabel="Search retried cases"
							shortcut
							className="w-full sm:w-80"
						/>
					</div>

					{filtered.length === 0 ? (
						<div className="rounded-xl border border-dashed bg-background py-12 text-center text-sm text-muted-foreground space-y-2">
							<p>{query ? `No retried cases match “${search.trim()}”.` : "No retries in this view."}</p>
							<button
								type="button"
								onClick={() => {
									setTrigger("all");
									setSearch("");
								}}
								className="text-xs font-medium text-primary underline underline-offset-4 hover:text-primary/80"
							>
								Clear filters
							</button>
						</div>
					) : (
						<Card className="min-w-0 overflow-hidden shadow-2xs">
							<div className="w-full overflow-x-auto">
								<Table className="min-w-[56rem] table-fixed">
									<TableHeader>
										<TableRow className="bg-muted/25 hover:bg-muted/25">
											<TableHead className="w-40">Retried</TableHead>
											<TableHead>Case</TableHead>
											<TableHead className="w-28">Trigger</TableHead>
											<TableHead className="w-56">Before</TableHead>
											<TableHead className="w-56">Now</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{filtered.map((retry) => (
											<TableRow key={retry.id} className="align-top">
												<TableCell className="whitespace-nowrap align-top text-xs tabular-nums text-muted-foreground">
													{formatUtcDateTime(retry.retriedAt)}
												</TableCell>
												<TableCell className="min-w-0 align-top">
													<Link
														href={`/submissions/${retry.submissionId}`}
														className="inline-flex items-center gap-1.5 font-mono text-xs font-medium text-primary hover:underline"
													>
														{retry.kind === "website" ? (
															<Globe className="size-3.5 shrink-0" />
														) : (
															<Mail className="size-3.5 shrink-0" />
														)}
														{retry.submissionId}
													</Link>
													<p className="mt-1 truncate font-mono text-xs text-muted-foreground" title={retry.target}>
														{retry.target}
													</p>
													<p className="mt-1 text-[11px] text-muted-foreground">
														Retried {retry.caseRetryCount === 1 ? "once" : `${retry.caseRetryCount} times`}
													</p>
												</TableCell>
												<TableCell className="align-top">
													<Badge
														variant={retry.trigger === "manual" ? "secondary" : "outline"}
														className="whitespace-nowrap capitalize"
													>
														{retry.trigger}
													</Badge>
												</TableCell>
												<TableCell className="align-top"><CaseState state={retry.before} /></TableCell>
												<TableCell className="align-top"><CaseState state={retry.now} /></TableCell>
											</TableRow>
										))}
									</TableBody>
								</Table>
							</div>
						</Card>
					)}
				</>
			)}
		</div>
	);
}
