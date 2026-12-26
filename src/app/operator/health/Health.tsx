import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { LaneHealth, WorkerHealth } from "@/lib/monitoring/worker_health";
import { cn } from "@/lib/util/cn";
import { OperatorPageHeader } from "../OperatorUI";

const description: Record<WorkerHealth["state"], string> = {
	unavailable: "No supervisor is attached to this server. Development mode runs without an embedded worker.",
	disabled: "The embedded worker is disabled by DISABLE_EMBEDDED_WORKER.",
	starting: "Starting the worker and recovering interrupted jobs. Waiting for the first heartbeat.",
	restarting: "The worker exited. The server will restart it automatically.",
	failed: "Startup failed. The worker will exit so the server can restart it.",
	overdue: "The worker has missed a minute of heartbeats. Check the process and its logs. Lane activity below is the last known snapshot.",
	queue_unavailable: "The worker is responding, but the queue could not be read. Check SQLite access and migrations.",
	ready: "The worker is responding. Each lane polls for its own jobs when a slot is free.",
};

const laneNames: Record<LaneHealth["lane"], string> = {
	control: "Control", external: "Initial reports", followup: "Follow-ups", sweep: "Sweeps", link: "Campaign links",
	discovery: "Discovery", liveness: "Site checks", visit: "Website visits", mail: "Email intake",
};

function Timestamp({ at }: { at: number }) {
	const iso = new Date(at).toISOString();
	return <time className="tabular-nums" dateTime={iso}>{iso.slice(0, 19).replace("T", " ")} UTC</time>;
}

function LaneRow({ lane }: { lane: LaneHealth }) {
	const { oldest, pause, state } = lane;
	return (
		<TableRow className="max-lg:grid max-lg:grid-cols-2 max-lg:gap-1 max-lg:p-2">
			<TableHead scope="row" className="px-4 font-medium text-foreground max-lg:h-auto max-lg:p-2">{laneNames[lane.lane]}</TableHead>
			<TableCell className="max-lg:text-right">
				<span className={cn("inline-block rounded bg-muted px-2 py-0.5 text-xs font-medium capitalize",
					state === "stalled" && "bg-destructive/10 text-destructive",
					state === "paused" && "bg-amber-500/10 text-amber-800 dark:text-amber-300",
					state === "busy" && "bg-primary/10 text-primary")}>
					{state[0]!.toUpperCase() + state.slice(1)}
				</span>
				{pause && (
					<p className="mt-1 text-xs text-muted-foreground">
						{pause.reason === "browser" ? "Browser unavailable" : "Model jobs paused"} until <Timestamp at={pause.until} />
						{lane.filter && " · Other jobs can run."}
					</p>
				)}
			</TableCell>
			<TableCell className="tabular-nums">
				<span aria-hidden className="block text-xs text-muted-foreground lg:hidden">Slots in use</span>
				{lane.busy} / {lane.slots}
			</TableCell>
			<TableCell>
				<span aria-hidden className="block text-xs text-muted-foreground lg:hidden">Last successful poll</span>
				{lane.lastPollAt === undefined ? "None yet" : <Timestamp at={lane.lastPollAt} />}
				{lane.lastError && <p className="mt-1 text-xs text-destructive">{lane.lastError}</p>}
			</TableCell>
			<TableCell className="col-span-2 pr-4">
				<span aria-hidden className="block text-xs text-muted-foreground lg:hidden">Oldest eligible job</span>
				{oldest ? <>
					<span className="block">{oldest.jobType.replaceAll("_", " ")} · #{oldest.id.toString()}</span>
					<span className="text-xs text-muted-foreground">{oldest.expiredLease ? "Lease expired" : "Due"} <Timestamp at={oldest.dueAt} /></span>
				</> : state === "unknown" ? "Unknown" : "None"}
			</TableCell>
		</TableRow>
	);
}

export function Health({ health }: { health: WorkerHealth }) {
	const stalled = health.lanes.filter((lane) => lane.state === "stalled");
	const failed = health.tasks.filter((task) => task.status === "failed");
	return (
		<div className="min-w-0 space-y-5">
			<OperatorPageHeader title="Worker health" description={description[health.state]}
				meta={<>
					Checked <Timestamp at={health.now} />
					{health.at !== undefined && <> · {health.readyAt !== undefined ? "Last heartbeat" : "State since"} <Timestamp at={health.at} /></>}
				</>}
				action={<form method="get" action="/operator/health">
					<Button type="submit" variant="outline"><RefreshCw aria-hidden /> Refresh</Button>
				</form>}
			/>

			{health.error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">{health.error}</p>}
			{stalled.length > 0 && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
				<strong>{stalled.map((lane) => laneNames[lane.lane]).join(", ")}</strong> — eligible work has waited at least a minute with a free slot and no successful poll. Check worker logs for queue errors.
			</p>}
			{health.lanes.length > 0 && (
				<section aria-labelledby="lane-title" className="space-y-2">
					<h2 id="lane-title" className="font-semibold">Queue lanes</h2>
					<div className="overflow-hidden rounded-xl border bg-background">
						<Table aria-labelledby="lane-title">
							<TableHeader className="bg-muted/40 max-lg:sr-only">
								<TableRow>
									<TableHead scope="col" className="pl-4">Lane</TableHead>
									<TableHead scope="col">State</TableHead>
									<TableHead scope="col">Slots in use</TableHead>
									<TableHead scope="col">Last successful poll</TableHead>
									<TableHead scope="col">Oldest eligible job</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>{health.lanes.map((lane) => <LaneRow key={lane.lane} lane={lane} />)}</TableBody>
						</Table>
					</div>
					<p className="text-xs text-muted-foreground">Eligibility excludes scheduled retries, locked work and paused job types. A busy lane can go without a poll until a slot opens.</p>
				</section>
			)}
			{health.tasks.length > 0 && (
				<details open={failed.length > 0} className="rounded-xl border bg-background p-4 text-sm">
					<summary className="cursor-pointer font-medium">Optional startup tasks · {health.tasks.length}{failed.length > 0 && ` · ${failed.length} failed`}</summary>
					<ul className="mt-3 divide-y">
						{health.tasks.map(({ name, status, error }) => (
							<li className="grid grid-cols-[1fr_auto] gap-x-4 py-2" key={name}>
								<span>{name}</span>
								<span className={cn("capitalize text-muted-foreground", status === "failed" && "text-destructive")}>{status}</span>
								{error && <span className="col-span-2 text-muted-foreground">{error}</span>}
							</li>
						))}
					</ul>
				</details>
			)}
		</div>
	);
}
