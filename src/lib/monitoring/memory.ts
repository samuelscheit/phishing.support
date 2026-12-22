import { readFileSync } from "node:fs";
import { join } from "node:path";

export type CgroupMemoryStats = {
	version: "v2" | "v1";
	currentBytes?: number;
	peakBytes?: number;
	maxBytes?: number | "max";
	oomEvents?: number;
	oomKillEvents?: number;
	oomGroupKillEvents?: number;
	highEvents?: number;
	maxEvents?: number;
};

export type ProcessMemorySnapshot = {
	rssBytes: number;
	heapTotalBytes: number;
	heapUsedBytes: number;
	externalBytes: number;
	arrayBuffersBytes: number;
	jscHeapSizeBytes?: number;
	jscHeapCapacityBytes?: number;
	jscExtraMemoryBytes?: number;
	jscObjectCount?: number;
	jscProtectedObjectCount?: number;
};

export type WorkerExitDiagnostic = {
	exitCode: number | null;
	signalCode: string | null;
	uptimeSeconds: number;
	oomKilled: boolean;
	oomKillDelta?: number;
	cgroup?: CgroupMemoryStats;
	serverMemory: ProcessMemorySnapshot;
	summary: string;
	fingerprintKey: string;
};

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;
/** Cgroup v1 reports ~9.22e18 (~PAGE_COUNTER_MAX) when no memory limit is set. */
const CGROUP_V1_UNLIMITED_THRESHOLD = 1e18;

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30 * 60_000;
export const DEFAULT_MEMORY_CHECK_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_HIGH_RSS_THRESHOLDS_BYTES: readonly number[] = [
	768 * MIB,
	1024 * MIB,
	1536 * MIB,
	2048 * MIB,
];
const RSS_HYSTERESIS_BYTES = 128 * MIB;

/** Format a byte count concisely for logs and diagnostics (e.g. `1.30 GiB`, `543.2 MiB`). */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	if (bytes >= GIB) return `${(bytes / GIB).toFixed(2)} GiB`;
	if (bytes >= MIB) return `${(bytes / MIB).toFixed(1)} MiB`;
	if (bytes >= KIB) return `${(bytes / KIB).toFixed(1)} KiB`;
	return `${Math.round(bytes)} B`;
}

function safeReadUtf8(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return undefined;
	const parsed = Number(trimmed);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function parseLimit(raw: string | undefined, isV1: boolean): number | "max" | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (trimmed === "max") return "max";
	const parsed = parseNonNegativeInt(trimmed);
	if (parsed === undefined) return undefined;
	if (isV1 && parsed >= CGROUP_V1_UNLIMITED_THRESHOLD) return "max";
	return parsed;
}

function parseKeyValueCounts(raw: string | undefined): Record<string, number> {
	const counts: Record<string, number> = {};
	if (!raw) return counts;
	for (const line of raw.split(/\r?\n/)) {
		const match = /^\s*([a-z0-9_]+)\s+(\d+)\s*$/i.exec(line);
		if (!match) continue;
		const parsed = Number(match[2]);
		if (Number.isFinite(parsed)) counts[match[1]!.toLowerCase()] = parsed;
	}
	return counts;
}

/**
 * Safely read Linux cgroup v2 (falling back to cgroup v1) memory counters and
 * OOM-kill event counts. Never throws on macOS or when files are absent.
 */
export function readCgroupMemoryStats(options: {
	cgroupRoot?: string;
	readText?: (path: string) => string | undefined;
} = {}): CgroupMemoryStats | undefined {
	const root = options.cgroupRoot ?? "/sys/fs/cgroup";
	const readText = options.readText ?? safeReadUtf8;

	// Cgroup v2 unified hierarchy.
	const v2Current = parseNonNegativeInt(readText(join(root, "memory.current")));
	const v2Peak = parseNonNegativeInt(readText(join(root, "memory.peak")));
	const v2Max = parseLimit(readText(join(root, "memory.max")), false);
	const v2Events = parseKeyValueCounts(readText(join(root, "memory.events")));
	if (
		v2Current !== undefined
		|| v2Peak !== undefined
		|| v2Max !== undefined
		|| Object.keys(v2Events).length > 0
	) {
		return {
			version: "v2",
			...(v2Current !== undefined ? { currentBytes: v2Current } : {}),
			...(v2Peak !== undefined ? { peakBytes: v2Peak } : {}),
			...(v2Max !== undefined ? { maxBytes: v2Max } : {}),
			...(v2Events.oom !== undefined ? { oomEvents: v2Events.oom } : {}),
			...(v2Events.oom_kill !== undefined ? { oomKillEvents: v2Events.oom_kill } : {}),
			...(v2Events.oom_group_kill !== undefined ? { oomGroupKillEvents: v2Events.oom_group_kill } : {}),
			...(v2Events.high !== undefined ? { highEvents: v2Events.high } : {}),
			...(v2Events.max !== undefined ? { maxEvents: v2Events.max } : {}),
		};
	}

	// Cgroup v1 memory controller fallback.
	const v1Dir = join(root, "memory");
	const v1Current = parseNonNegativeInt(readText(join(v1Dir, "memory.usage_in_bytes")));
	const v1Peak = parseNonNegativeInt(readText(join(v1Dir, "memory.max_usage_in_bytes")));
	const v1Max = parseLimit(readText(join(v1Dir, "memory.limit_in_bytes")), true);
	const v1Oom = parseKeyValueCounts(readText(join(v1Dir, "memory.oom_control")));
	if (
		v1Current !== undefined
		|| v1Peak !== undefined
		|| v1Max !== undefined
		|| v1Oom.oom_kill !== undefined
	) {
		return {
			version: "v1",
			...(v1Current !== undefined ? { currentBytes: v1Current } : {}),
			...(v1Peak !== undefined ? { peakBytes: v1Peak } : {}),
			...(v1Max !== undefined ? { maxBytes: v1Max } : {}),
			...(v1Oom.oom_kill !== undefined ? { oomKillEvents: v1Oom.oom_kill } : {}),
		};
	}

	return undefined;
}

type JscHeapStatsLike = {
	heapSize?: number;
	heapCapacity?: number;
	extraMemorySize?: number;
	objectCount?: number;
	protectedObjectCount?: number;
};

let jscHeapStatsFn: (() => JscHeapStatsLike) | null | undefined;

function readJscHeapStats(): JscHeapStatsLike | undefined {
	if (jscHeapStatsFn === undefined) {
		try {
			// Loaded dynamically so non-Bun bundlers never resolve `bun:jsc`.
			const mod = require("bun:jsc") as { heapStats?: () => JscHeapStatsLike };
			jscHeapStatsFn = typeof mod?.heapStats === "function" ? mod.heapStats : null;
		} catch {
			jscHeapStatsFn = null;
		}
	}
	if (!jscHeapStatsFn) return undefined;
	try {
		return jscHeapStatsFn();
	} catch {
		return undefined;
	}
}

/** Capture process RSS/heap/external/ArrayBuffer usage plus Bun JSC heap stats when available. */
export function readProcessMemorySnapshot(): ProcessMemorySnapshot {
	const usage = process.memoryUsage();
	const jsc = readJscHeapStats();
	return {
		rssBytes: usage.rss,
		heapTotalBytes: usage.heapTotal,
		heapUsedBytes: usage.heapUsed,
		externalBytes: usage.external,
		arrayBuffersBytes: usage.arrayBuffers,
		...(typeof jsc?.heapSize === "number" ? { jscHeapSizeBytes: jsc.heapSize } : {}),
		...(typeof jsc?.heapCapacity === "number" ? { jscHeapCapacityBytes: jsc.heapCapacity } : {}),
		...(typeof jsc?.extraMemorySize === "number" ? { jscExtraMemoryBytes: jsc.extraMemorySize } : {}),
		...(typeof jsc?.objectCount === "number" ? { jscObjectCount: jsc.objectCount } : {}),
		...(typeof jsc?.protectedObjectCount === "number" ? { jscProtectedObjectCount: jsc.protectedObjectCount } : {}),
	};
}

/** Format a cgroup stats struct into a compact log fragment. */
export function formatCgroupMemory(cgroup: CgroupMemoryStats): string {
	const parts: string[] = [];
	if (cgroup.currentBytes !== undefined) {
		const maxLabel = cgroup.maxBytes === "max"
			? "unlimited"
			: cgroup.maxBytes !== undefined
				? formatBytes(cgroup.maxBytes)
				: undefined;
		parts.push(maxLabel ? `current=${formatBytes(cgroup.currentBytes)}/${maxLabel}` : `current=${formatBytes(cgroup.currentBytes)}`);
	}
	if (cgroup.peakBytes !== undefined) parts.push(`peak=${formatBytes(cgroup.peakBytes)}`);
	if (cgroup.oomKillEvents !== undefined) parts.push(`oom_kill=${cgroup.oomKillEvents}`);
	if (cgroup.oomEvents !== undefined) parts.push(`oom=${cgroup.oomEvents}`);
	return `cgroup(${cgroup.version} ${parts.join(" ")})`;
}

/** Format a process memory snapshot (and optional cgroup summary) for container logs. */
export function formatProcessMemorySnapshot(snapshot: ProcessMemorySnapshot, cgroup?: CgroupMemoryStats): string {
	const parts = [
		`rss=${formatBytes(snapshot.rssBytes)}`,
		`heap=${formatBytes(snapshot.heapUsedBytes)}/${formatBytes(snapshot.heapTotalBytes)}`,
		`ext=${formatBytes(snapshot.externalBytes)}`,
		`ab=${formatBytes(snapshot.arrayBuffersBytes)}`,
	];
	if (snapshot.jscHeapSizeBytes !== undefined) {
		const cap = snapshot.jscHeapCapacityBytes !== undefined ? `/${formatBytes(snapshot.jscHeapCapacityBytes)}` : "";
		parts.push(`jscHeap=${formatBytes(snapshot.jscHeapSizeBytes)}${cap}`);
	}
	if (snapshot.jscExtraMemoryBytes !== undefined) parts.push(`jscExtra=${formatBytes(snapshot.jscExtraMemoryBytes)}`);
	if (snapshot.jscObjectCount !== undefined) parts.push(`objs=${snapshot.jscObjectCount}`);
	if (cgroup) parts.push(formatCgroupMemory(cgroup));
	return parts.join(" ");
}

/** Build structured diagnostics and a stable fingerprint key for an unexpected child worker exit. */
export function diagnoseWorkerExit(params: {
	exitCode: number | null;
	signalCode: string | null;
	uptimeMs: number;
	previousOomKills?: number;
	cgroup?: CgroupMemoryStats;
	serverMemory?: ProcessMemorySnapshot;
}): WorkerExitDiagnostic {
	const { exitCode, signalCode, cgroup } = params;
	const uptimeSeconds = Math.max(0, Math.round(params.uptimeMs / 1_000));
	const serverMemory = params.serverMemory ?? readProcessMemorySnapshot();
	const oomKillDelta = cgroup?.oomKillEvents !== undefined && params.previousOomKills !== undefined
		? Math.max(0, cgroup.oomKillEvents - params.previousOomKills)
		: undefined;
	const killedBySigkill = signalCode === "SIGKILL" || exitCode === 137;
	const oomKilled = killedBySigkill && oomKillDelta !== undefined && oomKillDelta > 0;

	const details: string[] = [];
	if (signalCode) details.push(`signal=${signalCode}`);
	if (oomKilled) details.push(`cgroup OOM kill (+${oomKillDelta})`);
	else if (oomKillDelta !== undefined && oomKillDelta > 0) details.push(`cgroup oom_kill=+${oomKillDelta}`);
	details.push(`uptime=${uptimeSeconds}s`);
	if (cgroup) details.push(formatCgroupMemory(cgroup));
	details.push(`server ${formatProcessMemorySnapshot(serverMemory)}`);

	const exitLabel = exitCode !== null ? `code ${exitCode}` : `signal ${signalCode ?? "unknown"}`;
	const summary = `Worker exited with ${exitLabel} (${details.join(", ")})`;
	const fingerprintKey = `worker_exit:${exitCode ?? signalCode ?? "unknown"}${oomKilled ? ":oom" : ""}`;

	return {
		exitCode,
		signalCode,
		uptimeSeconds,
		oomKilled,
		...(oomKillDelta !== undefined ? { oomKillDelta } : {}),
		...(cgroup ? { cgroup } : {}),
		serverMemory,
		summary,
		fingerprintKey,
	};
}

export type WorkerMemoryMonitorOptions = {
	heartbeatIntervalMs?: number;
	checkIntervalMs?: number;
	highRssThresholdsBytes?: readonly number[];
	onHighRss?: (snapshot: ProcessMemorySnapshot) => void;
	log?: (line: string) => void;
	warn?: (line: string) => void;
	readMemory?: () => ProcessMemorySnapshot;
	readCgroup?: () => CgroupMemoryStats | undefined;
	now?: () => number;
};

/**
 * Periodic worker memory heartbeat (default every 30 min) plus faster high-RSS
 * threshold warnings (checked every 5 min) so memory growth is visible in
 * container logs well before a cgroup OOM kill.
 */
export function startWorkerMemoryMonitor(options: WorkerMemoryMonitorOptions = {}): () => void {
	const heartbeatIntervalMs = Math.max(10, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
	const checkIntervalMs = Math.max(10, Math.min(heartbeatIntervalMs, options.checkIntervalMs ?? DEFAULT_MEMORY_CHECK_INTERVAL_MS));
	const thresholds = [...(options.highRssThresholdsBytes ?? DEFAULT_HIGH_RSS_THRESHOLDS_BYTES)].sort((a, b) => a - b);
	const readMemory = options.readMemory ?? readProcessMemorySnapshot;
	const readCgroup = options.readCgroup ?? readCgroupMemoryStats;
	const log = options.log ?? ((line: string) => console.log(line));
	const warn = options.warn ?? ((line: string) => console.warn(line));
	const now = options.now ?? Date.now;

	let lastHeartbeatAt = now();
	let highestWarnedThreshold = 0;

	const tick = () => {
		const snapshot = readMemory();
		const cgroup = readCgroup();
		const currentMs = now();

		const crossed = thresholds.filter((limit) => snapshot.rssBytes >= limit).at(-1);
		if (crossed !== undefined && crossed > highestWarnedThreshold) {
			highestWarnedThreshold = crossed;
			warn(`[worker-memory] high RSS (>= ${formatBytes(crossed)}): ${formatProcessMemorySnapshot(snapshot, cgroup)}`);
			options.onHighRss?.(snapshot);
		} else if (highestWarnedThreshold > 0 && snapshot.rssBytes < highestWarnedThreshold - RSS_HYSTERESIS_BYTES) {
			highestWarnedThreshold = crossed ?? 0;
		}

		if (currentMs - lastHeartbeatAt >= heartbeatIntervalMs) {
			lastHeartbeatAt = currentMs;
			log(`[worker-memory] heartbeat: ${formatProcessMemorySnapshot(snapshot, cgroup)}`);
			if (crossed !== undefined) options.onHighRss?.(snapshot);
		}
	};

	const timer = setInterval(tick, checkIntervalMs);
	timer.unref?.();
	return () => clearInterval(timer);
}
