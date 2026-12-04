import {
	computeErrorFingerprint,
	describeUnknownError,
	sanitizeContext,
	type ProductionErrorSource,
} from "./fingerprint";
import {
	createGitHubIssueClient,
	parseIncidentMetadata,
	renderIssueBody,
	renderIssueLabels,
	renderIssueTitle,
	renderReopenComment,
	type GitHubErrorReportingConfig,
	type GitHubIssueClient,
	type IncidentSnapshot,
} from "./github_issues";

export type ProductionErrorInput = {
	source: ProductionErrorSource;
	category: string;
	error: unknown;
	/** Optional explicit stable key to control grouping beyond message/stack. */
	fingerprintKey?: string;
	providerKey?: string;
	routePath?: string;
	jobType?: string;
	context?: Record<string, unknown>;
};

export type ProductionErrorReporter = {
	/** Record an error and asynchronously sync it to GitHub; never throws. */
	report(input: ProductionErrorInput): Promise<void>;
	/** Wait up to `timeoutMs` for pending/in-flight syncs to settle. */
	flush(timeoutMs?: number): Promise<void>;
	/** Cancel any scheduled trailing timers. */
	dispose(): void;
};

type IncidentEntry = {
	fingerprint: string;
	source: ProductionErrorSource;
	category: string;
	providerKey?: string;
	routePath?: string;
	jobType?: string;
	errorName: string;
	message: string;
	stack?: string;
	context: Record<string, unknown>;
	firstSeenIso: string;
	lastSeenIso: string;
	/** Occurrences since the last successful GitHub sync. */
	pendingCount: number;
	/** Cumulative count confirmed written to GitHub so far. */
	syncedCount: number;
	issueNumber?: number;
	lastSyncedAtMs?: number;
	trailingTimer?: ReturnType<typeof setTimeout>;
};

export type ProductionErrorReporterDependencies = {
	client?: GitHubIssueClient;
	fetch?: typeof fetch;
	now?: () => number;
	maxCachedFingerprints?: number;
	logError?: (message: string, error?: unknown) => void;
};

const DEFAULT_MAX_CACHED_FINGERPRINTS = 500;
const ONE_HOUR_MS = 60 * 60_000;

/**
 * Stateless in-memory deduplicating GitHub issue reporter:
 * - Coalesces concurrent bursts per fingerprint (single-flight lock) so duplicate issues are never raced.
 * - Searches GitHub by hidden `<!-- error-fingerprint:... -->` marker on cache miss and preserves cumulative count across restarts.
 * - Updates open issues in place (throttled by `updateCooldownMs` with a trailing flush).
 * - Reopens closed issues and adds a regression comment when an error recurs.
 * - Enforces a sliding hourly cap on newly created issues and honors GitHub rate-limit headers.
 */
export function createProductionErrorReporter(
	config: GitHubErrorReportingConfig,
	dependencies: ProductionErrorReporterDependencies = {},
): ProductionErrorReporter {
	const now = dependencies.now ?? Date.now;
	const client = dependencies.client ?? createGitHubIssueClient(config, {
		...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
		now,
	});
	const maxCached = dependencies.maxCachedFingerprints ?? DEFAULT_MAX_CACHED_FINGERPRINTS;
	const logError = dependencies.logError ?? ((message: string, error?: unknown) => console.error(message, error ?? ""));

	const incidents = new Map<string, IncidentEntry>();
	const inFlight = new Map<string, Promise<void>>();
	const createdTimestamps: number[] = [];
	let disposed = false;

	function touchLru(entry: IncidentEntry): void {
		incidents.delete(entry.fingerprint);
		incidents.set(entry.fingerprint, entry);
		while (incidents.size > maxCached) {
			const oldestKey = incidents.keys().next().value;
			if (!oldestKey || oldestKey === entry.fingerprint) break;
			const oldest = incidents.get(oldestKey);
			if (oldest?.trailingTimer) clearTimeout(oldest.trailingTimer);
			incidents.delete(oldestKey);
		}
	}

	function canCreateNewIssue(currentMs: number): boolean {
		while (createdTimestamps.length > 0 && currentMs - createdTimestamps[0]! >= ONE_HOUR_MS) {
			createdTimestamps.shift();
		}
		return createdTimestamps.length < config.maxNewIssuesPerHour;
	}

	function snapshotOf(entry: IncidentEntry, totalCount: number, firstSeenIso: string): IncidentSnapshot {
		return {
			fingerprint: entry.fingerprint,
			source: entry.source,
			category: entry.category,
			...(entry.providerKey ? { providerKey: entry.providerKey } : {}),
			...(entry.routePath ? { routePath: entry.routePath } : {}),
			...(entry.jobType ? { jobType: entry.jobType } : {}),
			errorName: entry.errorName,
			message: entry.message,
			...(entry.stack ? { stack: entry.stack } : {}),
			context: entry.context,
			totalCount,
			firstSeenIso,
			lastSeenIso: entry.lastSeenIso,
		};
	}

	function clearTrailingTimer(entry: IncidentEntry): void {
		if (!entry.trailingTimer) return;
		clearTimeout(entry.trailingTimer);
		entry.trailingTimer = undefined;
	}

	function scheduleTrailingFlush(entry: IncidentEntry, delayMs: number): void {
		if (disposed || entry.trailingTimer) return;
		const timer = setTimeout(() => {
			entry.trailingTimer = undefined;
			if (!disposed && entry.pendingCount > 0) void triggerSync(entry.fingerprint, false);
		}, Math.max(10, delayMs));
		timer.unref?.();
		entry.trailingTimer = timer;
	}

	async function syncOnce(fingerprint: string, force: boolean): Promise<void> {
		const entry = incidents.get(fingerprint);
		if (!entry || entry.pendingCount <= 0) return;

		const currentMs = now();
		if (client.rateLimitedUntilMs > currentMs) {
			scheduleTrailingFlush(entry, client.rateLimitedUntilMs - currentMs);
			return;
		}
		if (!force && entry.issueNumber !== undefined && entry.lastSyncedAtMs !== undefined) {
			const elapsed = currentMs - entry.lastSyncedAtMs;
			if (elapsed < config.updateCooldownMs) {
				scheduleTrailingFlush(entry, config.updateCooldownMs - elapsed);
				return;
			}
		}

		clearTrailingTimer(entry);
		const delta = entry.pendingCount;
		try {
			let existing = entry.issueNumber !== undefined
				? await client.getIssue(entry.issueNumber)
				: await client.findByFingerprint(fingerprint);

			if (!existing && entry.issueNumber !== undefined) {
				// Cached issue vanished (404): fall back to search once before creating.
				entry.issueNumber = undefined;
				existing = await client.findByFingerprint(fingerprint);
			}

			if (existing) {
				const parsed = parseIncidentMetadata(existing.body);
				const firstSeenIso = parsed.firstSeenIso ?? entry.firstSeenIso;
				const totalCount = Math.max(entry.syncedCount, parsed.count) + delta;
				const snapshot = snapshotOf(entry, totalCount, firstSeenIso);
				const body = renderIssueBody(snapshot);
				if (existing.state === "closed") {
					await client.updateIssue(existing.number, { body, state: "open" });
					await client.commentOnIssue(existing.number, renderReopenComment(snapshot));
				} else {
					await client.updateIssue(existing.number, { body });
				}
				entry.issueNumber = existing.number;
				entry.firstSeenIso = firstSeenIso;
				entry.syncedCount = totalCount;
				entry.pendingCount = Math.max(0, entry.pendingCount - delta);
				entry.lastSyncedAtMs = now();
			} else {
				const nowMs = now();
				if (!canCreateNewIssue(nowMs)) {
					logError(`[monitoring] Hourly cap (${config.maxNewIssuesPerHour}) reached; suppressing new GitHub issue for ${fingerprint}`);
					return;
				}
				const totalCount = entry.syncedCount + delta;
				const snapshot = snapshotOf(entry, totalCount, entry.firstSeenIso);
				const created = await client.createIssue({
					title: renderIssueTitle(snapshot),
					body: renderIssueBody(snapshot),
					labels: renderIssueLabels(config.labels, snapshot),
				});
				createdTimestamps.push(nowMs);
				entry.issueNumber = created.number;
				entry.syncedCount = totalCount;
				entry.pendingCount = Math.max(0, entry.pendingCount - delta);
				entry.lastSyncedAtMs = now();
			}
		} catch (error) {
			logError(`[monitoring] Failed to sync GitHub error issue (${fingerprint}):`, error);
			return;
		}

		// If more errors arrived while syncing, schedule a trailing update rather than dropping them.
		if (entry.pendingCount > 0 && !disposed) {
			if (config.updateCooldownMs === 0) await syncOnce(fingerprint, false);
			else scheduleTrailingFlush(entry, config.updateCooldownMs);
		}
	}

	function triggerSync(fingerprint: string, force: boolean): Promise<void> {
		const running = inFlight.get(fingerprint);
		if (running) return running;
		const run = syncOnce(fingerprint, force).finally(() => {
			inFlight.delete(fingerprint);
		});
		inFlight.set(fingerprint, run);
		return run;
	}

	return {
		async report(input: ProductionErrorInput): Promise<void> {
			if (disposed) return;
			try {
				const described = describeUnknownError(input.error);
				const fingerprint = computeErrorFingerprint({
					source: input.source,
					category: input.category,
					...(input.fingerprintKey ? { fingerprintKey: input.fingerprintKey } : {}),
					...(input.providerKey ? { providerKey: input.providerKey } : {}),
					...(input.routePath ? { routePath: input.routePath } : {}),
					...(input.jobType ? { jobType: input.jobType } : {}),
					errorName: described.name,
					message: described.message,
					...(described.stack ? { stack: described.stack } : {}),
				});
				const seenIso = new Date(now()).toISOString();
				const sanitizedContext = (sanitizeContext(input.context ?? {}) as Record<string, unknown>) ?? {};
				const existing = incidents.get(fingerprint);
				if (existing) {
					existing.errorName = described.name;
					existing.message = described.message;
					if (described.stack) existing.stack = described.stack;
					existing.context = sanitizedContext;
					existing.lastSeenIso = seenIso;
					existing.pendingCount += 1;
					touchLru(existing);
				} else {
					const created: IncidentEntry = {
						fingerprint,
						source: input.source,
						category: input.category,
						...(input.providerKey ? { providerKey: input.providerKey } : {}),
						...(input.routePath ? { routePath: input.routePath } : {}),
						...(input.jobType ? { jobType: input.jobType } : {}),
						errorName: described.name,
						message: described.message,
						...(described.stack ? { stack: described.stack } : {}),
						context: sanitizedContext,
						firstSeenIso: seenIso,
						lastSeenIso: seenIso,
						pendingCount: 1,
						syncedCount: 0,
					};
					touchLru(created);
				}
				await triggerSync(fingerprint, false);
			} catch (error) {
				logError("[monitoring] Unexpected error inside production error reporter:", error);
			}
		},

		async flush(timeoutMs = 3_000): Promise<void> {
			const tasks: Promise<void>[] = [];
			for (const entry of incidents.values()) {
				clearTrailingTimer(entry);
				if (entry.pendingCount > 0) tasks.push(triggerSync(entry.fingerprint, true));
			}
			for (const running of inFlight.values()) tasks.push(running);
			if (tasks.length === 0) return;
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					Promise.allSettled(tasks),
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, Math.max(0, timeoutMs));
						timer.unref?.();
					}),
				]);
			} finally {
				if (timer) clearTimeout(timer);
			}
		},

		dispose(): void {
			disposed = true;
			for (const entry of incidents.values()) clearTrailingTimer(entry);
		},
	};
}
