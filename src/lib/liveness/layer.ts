import { HOUR_MS } from "../util/date_time";
import type { SiteCheck, SiteCheckState } from "./schema";

/** The part of a site's infrastructure that took it down; `backend` is the hosting of the data drops it sends stolen data to. */
export type SiteCheckLayer = "registrar" | "host" | "cdn" | "backend";

/** Which layer a state shows acting on the site; undefined while the site is up. */
export function siteCheckLayer(state: SiteCheckState): SiteCheckLayer | undefined {
	switch (state) {
		case "domain_gone":
		case "domain_suspended":
		case "parked":
			return "registrar";
		case "removed":
		case "host_suspended":
		case "unreachable":
		case "persistently_unreachable":
			return "host";
		case "cdn_blocked":
			return "cdn";
		case "backend_down":
			return "backend";
		case "online":
		case "redirected":
			return undefined;
	}
}

/** The visit found the site gone. `unreachable` is down only when it lasts (see `takedownOf`). */
export function isDown(state: SiteCheckState): boolean {
	return siteCheckLayer(state) !== undefined;
}

/** The site answered: with its content, or by sending the visit elsewhere. */
export function isUp(state: SiteCheckState): boolean {
	return !isDown(state);
}

/** The site did not answer, on this check alone or for days (`persistently_unreachable`). */
function isUnreachable(state: SiteCheckState): boolean {
	return state === "unreachable" || state === "persistently_unreachable";
}

/**
 * How many checks in a row, spanning how long, must find a site not
 * answering before that is a takedown: servers fail for hours, a site
 * nobody restores for three days is gone (electrofringe.net, a data drop
 * unreachable on every check since 2026-11-21, case 382141353854769041).
 */
export const PERSISTENT_UNREACHABLE_CHECKS = 3;
export const PERSISTENT_UNREACHABLE_MS = 72 * HOUR_MS;

/**
 * The latest checks (ascending) are an unbroken run of `unreachable` (or
 * `persistently_unreachable`) of at least `PERSISTENT_UNREACHABLE_CHECKS`
 * spanning at least `PERSISTENT_UNREACHABLE_MS`. Any other state ends the run.
 */
export function persistentlyUnreachable(checks: readonly Pick<SiteCheck, "state" | "checkedAt">[]): boolean {
	const start = checks.findLastIndex((check) => !isUnreachable(check.state)) + 1;
	const run = checks.slice(start);
	return run.length >= PERSISTENT_UNREACHABLE_CHECKS && run.at(-1)!.checkedAt.getTime() - run[0]!.checkedAt.getTime() >= PERSISTENT_UNREACHABLE_MS;
}

/**
 * When a site whose latest check was `unreachable` (not yet
 * `persistently_unreachable`) must be checked again so an unbroken outage can
 * reach `PERSISTENT_UNREACHABLE_CHECKS` checks over `PERSISTENT_UNREACHABLE_MS`
 * even in the sparse tail of the schedule or past its end. Undefined once the
 * latest check is no longer `unreachable`.
 */
export function unreachableRecheckAt(
	checks: readonly Pick<SiteCheck, "state" | "checkedAt">[],
	reportedAt: Date,
	minStepMs: number = HOUR_MS,
): Date | undefined {
	const relevant = checks.filter((check) => check.checkedAt.getTime() >= reportedAt.getTime());
	const latest = relevant.at(-1);
	if (!latest || latest.state !== "unreachable") return undefined;
	const start = relevant.findLastIndex((check) => !isUnreachable(check.state)) + 1;
	const run = relevant.slice(start);
	const remainingChecks = Math.max(1, PERSISTENT_UNREACHABLE_CHECKS - run.length);
	const remainingMs = run[0]!.checkedAt.getTime() + PERSISTENT_UNREACHABLE_MS - latest.checkedAt.getTime();
	const step = remainingMs <= 0 ? minStepMs : Math.ceil(remainingMs / remainingChecks);
	return new Date(latest.checkedAt.getTime() + step);
}

/** A first check this soon after the report dates a takedown it finds to within that time. */
const EXACT_FIRST_CHECK_MS = 2 * 60 * 60_000;

export type Takedown = {
	/** The first check after the report that found the site down. */
	downAt?: Date;
	/** The last check before `downAt` (or the latest one) that found it up; the report itself when none did, since the analysis saw it up then. */
	lastOnlineAt: Date;
	/** The layer that took the site down. */
	layer?: SiteCheckLayer;
	/** The latest check's state. */
	state?: SiteCheckState;
	/** The latest check found the site up, also after a takedown it came back from. */
	stillOnline: boolean;
	/**
	 * `downAt` is close to the takedown: a check after the report still found
	 * the site up, or the first check came within two hours of the report.
	 * Otherwise the takedown may have happened any time before `downAt`.
	 */
	exactTime: boolean;
};

/**
 * When and how one target's site went down, from its checks in ascending
 * order. Checks before the report are not about the reported site and are
 * ignored. A site not answering is a server failing as often as a
 * takedown, so a run of `unreachable` counts, from its first check, only
 * when it lasts (`persistentlyUnreachable`) or ends in another down state;
 * its layer is then the one that state names.
 */
export function takedownOf(checks: readonly Pick<SiteCheck, "state" | "checkedAt">[], reportedAt: Date): Takedown {
	const relevant = checks.filter((check) => check.checkedAt.getTime() >= reportedAt.getTime());
	const latest = relevant.at(-1);
	const downIndex = relevant.findIndex((check, index) => {
		if (!isDown(check.state)) return false;
		if (check.state !== "unreachable") return true;
		const end = relevant.findIndex((later, laterIndex) => laterIndex > index && !isUnreachable(later.state));
		const run = relevant.slice(index, end === -1 ? undefined : end);
		const after = end === -1 ? undefined : relevant[end];
		return persistentlyUnreachable(run) || (after !== undefined && isDown(after.state));
	});
	const down = relevant[downIndex];
	const before = down ? relevant.slice(0, downIndex) : relevant;
	const lastOnline = before.findLast((check) => isUp(check.state));
	const base = {
		lastOnlineAt: lastOnline?.checkedAt ?? reportedAt,
		...(latest ? { state: latest.state } : {}),
		stillOnline: latest !== undefined && isUp(latest.state),
	};
	if (!down) return { ...base, exactTime: false };
	const first = relevant[0]!;
	return {
		...base,
		downAt: down.checkedAt,
		layer: takedownLayer(relevant.slice(downIndex)),
		exactTime: lastOnline !== undefined || first.checkedAt.getTime() - reportedAt.getTime() <= EXACT_FIRST_CHECK_MS,
	};
}

/** The layer of a down streak: the first state in it that names one more precisely than not answering. */
function takedownLayer(streak: readonly Pick<SiteCheck, "state">[]): SiteCheckLayer | undefined {
	for (const check of streak) {
		if (isUp(check.state)) break;
		if (!isUnreachable(check.state)) return siteCheckLayer(check.state);
	}
	return siteCheckLayer(streak[0]!.state);
}
