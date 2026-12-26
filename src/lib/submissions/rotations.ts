import { sql } from "drizzle-orm";
import { chainDestination } from "@/lib/abuse/origin/redirector_watch";
import { getDb } from "@/lib/db";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { CONTENT_VERIFIED_EVENT } from "@/lib/liveness/content";
import { HOST_MOVED_EVENT } from "@/lib/liveness/moves";
import { siteHistory, siteObservations } from "@/lib/liveness/observations";
import type { SiteCheckState } from "@/lib/liveness/schema";
import { websiteSite } from "@/lib/website/info/site";
import type { SubmissionReport } from "./abuse_details";

/** A short list of links is for display only. The outcome travels with its report. */
export type WatchFollowUp = {
	id: string;
	createdAt: Date;
	status: string;
	feederHost: string;
	destinationHost: string;
	takenDown: boolean;
};

export type RotationCoverage = {
	total: number;
	unresolved: number;
	confirmedRemovalAt?: Date;
};

const DISPLAY_LIMIT = 10;

/**
 * One batch for every destination, including cases joined to another report.
 * The UNION keeps checks and verifications in sequence without a cross product.
 * Nothing of the reports' correspondence or evidence files is loaded here.
 */
async function destinationRemovals(ids: bigint[]): Promise<Map<bigint, Date>> {
	if (!ids.length) return new Map();
	const db = await getDb();
	const rows = db.all<{
		child: bigint; target: bigint; state: SiteCheckState | null; checked: bigint | null; eventType: string | null; verification: string | null;
	}>(sql`
		WITH children AS (SELECT CAST(value AS INTEGER) AS id FROM json_each(${JSON.stringify(ids.map(String))})),
		links AS (
			SELECT c.id AS child, r.id AS report FROM children c JOIN abuse_reports r ON r.submission_id = c.id
			WHERE r.idempotency_key IS NULL AND r.status <> 'canceled'
			UNION
			SELECT c.id, j.report_id FROM children c JOIN abuse_report_cases j ON j.submission_id = c.id
			JOIN abuse_reports r ON r.id = j.report_id WHERE j.role = 'primary' AND r.status <> 'canceled'
		), targets AS (
			SELECT l.child, l.report, t.id AS target FROM links l JOIN abuse_targets t ON t.report_id = l.report
			WHERE t.target_type IN ('domain', 'ip')
		)
		SELECT t.child, t.target, c.state, c.checked_at AS checked, NULL AS eventType, NULL AS verification
		FROM targets t LEFT JOIN site_checks c ON c.target_id = t.target
		UNION ALL
		SELECT t.child, t.target, NULL, e.created_at, e.event_type, e.data FROM targets t JOIN abuse_events e
		ON e.report_id = t.report AND e.target_id = t.target AND e.event_type IN (${CONTENT_VERIFIED_EVENT}, ${HOST_MOVED_EVENT})
		ORDER BY checked
	`);
	const removed = new Map<bigint, Date>();
	for (const [child, records] of Map.groupBy(rows, (row) => row.child)) {
		const targets = Map.groupBy(records, (row) => row.target);
		const times: number[] = [];
		for (const [targetId, evidence] of targets) {
			const checks = evidence.flatMap(({ state, checked }) => state && checked !== null ? [{ state, checkedAt: new Date(Number(checked)) }] : []);
			const events = evidence.flatMap(({ eventType, verification }) => eventType && verification
				? [{ targetId, eventType, data: JSON.parse(verification) }] : []);
			const { confirmedRemovalAt } = siteHistory(siteObservations(targetId, checks, events));
			if (confirmedRemovalAt) times.push(confirmedRemovalAt.getTime());
		}
		if (times.length === targets.size) removed.set(child, new Date(Math.max(...times)));
	}
	return removed;
}

/** The newest case for each distinct destination supplies its current evidence. */
export async function withRotations(reports: SubmissionReport[]) {
	const bySource = new Map(reports.filter((report) => report.status !== "canceled").map((report) => [`redirector-watch:${report.id}`, report]));
	const children = await SubmissionsEntity.listBySources([...bySource.keys()]);
	const destinations = new Map<string, { child: (typeof children)[number]; parent: bigint; feederHost: string; destinationHost: string }>();
	for (const child of children) {
		const parent = child.source && bySource.get(child.source);
		if (!parent || child.data.kind !== "website" || child.status === "retracted" || child.status === "invalid" || child.status === "failed") continue;
		const website = child.data.website;
		const destination = chainDestination(website, website.url);
		if (!destination) continue;
		const site = websiteSite(destination);
		const key = `${parent.id}:${site}`;
		if ((parent.tenant ?? parent.target?.toLowerCase()) === site || destinations.has(key)) continue;
		destinations.set(key, { child, parent: parent.id, feederHost: new URL(website.url).hostname, destinationHost: new URL(destination).hostname });
	}
	const coverage = new Map<bigint, RotationCoverage>();
	const watchFollowUps: WatchFollowUp[] = [];
	const removals = await destinationRemovals([...destinations.values()].map(({ child }) => child.id));
	for (const { child, parent, feederHost, destinationHost } of destinations.values()) {
		const summary: RotationCoverage = coverage.get(parent) ?? { total: 0, unresolved: 0 };
		const removed = removals.get(child.id);
		summary.total++;
		if (!removed) summary.unresolved++;
		else if (!summary.confirmedRemovalAt || removed > summary.confirmedRemovalAt) summary.confirmedRemovalAt = removed;
		coverage.set(parent, summary);
		if (watchFollowUps.length < DISPLAY_LIMIT) watchFollowUps.push({
			id: String(child.id), createdAt: child.createdAt, status: child.status, feederHost, destinationHost, takenDown: Boolean(removed),
		});
	}
	return {
		watchFollowUps,
		reports: reports.map((report) => coverage.has(report.id) ? { ...report, rotations: coverage.get(report.id) } : report),
	};
}
