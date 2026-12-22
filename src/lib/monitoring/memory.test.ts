import { describe, expect, test } from "bun:test";

import { computeErrorFingerprint } from "./fingerprint";
import {
	diagnoseWorkerExit,
	formatBytes,
	formatProcessMemorySnapshot,
	readCgroupMemoryStats,
	readProcessMemorySnapshot,
	startWorkerMemoryMonitor,
	type ProcessMemorySnapshot,
} from "./memory";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

describe("memory & cgroup OOM diagnostics", () => {
	test("formatBytes formats bytes across B, KiB, MiB, and GiB", () => {
		expect(formatBytes(-5)).toBe("0 B");
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(64 * 1024)).toBe("64.0 KiB");
		expect(formatBytes(543.2 * MIB)).toBe("543.2 MiB");
		expect(formatBytes(1.3 * GIB)).toBe("1.30 GiB");
	});

	test("readCgroupMemoryStats parses cgroup v2 files and memory.events", () => {
		const files: Record<string, string> = {
			"/sys/fs/cgroup/memory.current": `${Math.round(3.5 * GIB)}\n`,
			"/sys/fs/cgroup/memory.peak": `${Math.round(3.98 * GIB)}\n`,
			"/sys/fs/cgroup/memory.max": `${4 * GIB}\n`,
			"/sys/fs/cgroup/memory.events": "low 0\nhigh 12\nmax 3\noom 1\noom_kill 2\noom_group_kill 0\n",
		};
		expect(readCgroupMemoryStats({ readText: (path) => files[path] })).toEqual({
			version: "v2",
			currentBytes: Math.round(3.5 * GIB),
			peakBytes: Math.round(3.98 * GIB),
			maxBytes: 4 * GIB,
			highEvents: 12,
			maxEvents: 3,
			oomEvents: 1,
			oomKillEvents: 2,
			oomGroupKillEvents: 0,
		});

		const unlimited = readCgroupMemoryStats({
			readText: (path) => (path === "/sys/fs/cgroup/memory.max" ? "max\n" : undefined),
		});
		expect(unlimited).toEqual({ version: "v2", maxBytes: "max" });
	});

	test("readCgroupMemoryStats falls back to cgroup v1 and returns undefined when unavailable", () => {
		const files: Record<string, string> = {
			"/sys/fs/cgroup/memory/memory.usage_in_bytes": `${2 * GIB}\n`,
			"/sys/fs/cgroup/memory/memory.max_usage_in_bytes": `${3 * GIB}\n`,
			"/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712\n",
			"/sys/fs/cgroup/memory/memory.oom_control": "oom_kill_disable 0\nunder_oom 0\noom_kill 4\n",
		};
		expect(readCgroupMemoryStats({ readText: (path) => files[path] })).toEqual({
			version: "v1",
			currentBytes: 2 * GIB,
			peakBytes: 3 * GIB,
			maxBytes: "max",
			oomKillEvents: 4,
		});

		expect(readCgroupMemoryStats({ cgroupRoot: "/nonexistent/cgroup/path" })).toBeUndefined();
	});

	test("readProcessMemorySnapshot captures Node/Bun process and JSC heap counters", () => {
		const snapshot = readProcessMemorySnapshot();
		expect(snapshot.rssBytes).toBeGreaterThan(0);
		expect(snapshot.heapTotalBytes).toBeGreaterThan(0);
		expect(snapshot.heapUsedBytes).toBeGreaterThan(0);
		expect(snapshot.jscHeapSizeBytes).toBeGreaterThan(0);
		expect(snapshot.jscObjectCount).toBeGreaterThan(0);

		const line = formatProcessMemorySnapshot(snapshot, {
			version: "v2",
			currentBytes: 2 * GIB,
			peakBytes: 3 * GIB,
			maxBytes: 4 * GIB,
			oomKillEvents: 1,
		});
		expect(line).toContain("rss=");
		expect(line).toContain("jscHeap=");
		expect(line).toContain("cgroup(v2 current=2.00 GiB/4.00 GiB peak=3.00 GiB oom_kill=1)");
	});

	test("diagnoseWorkerExit detects cgroup OOM kills and produces stable fingerprint keys", () => {
		const serverMemory: ProcessMemorySnapshot = {
			rssBytes: 543 * MIB,
			heapTotalBytes: 128 * MIB,
			heapUsedBytes: 96 * MIB,
			externalBytes: 12 * MIB,
			arrayBuffersBytes: 4 * MIB,
		};
		const oomA = diagnoseWorkerExit({
			exitCode: 137,
			signalCode: "SIGKILL",
			uptimeMs: 14_400_000,
			previousOomKills: 1,
			cgroup: {
				version: "v2",
				currentBytes: Math.round(3.92 * GIB),
				peakBytes: 4 * GIB,
				maxBytes: 4 * GIB,
				oomKillEvents: 2,
			},
			serverMemory,
		});
		const oomB = diagnoseWorkerExit({
			exitCode: 137,
			signalCode: "SIGKILL",
			uptimeMs: 7_200_000,
			previousOomKills: 2,
			cgroup: {
				version: "v2",
				currentBytes: Math.round(3.85 * GIB),
				peakBytes: 4 * GIB,
				maxBytes: 4 * GIB,
				oomKillEvents: 3,
			},
			serverMemory,
		});
		expect(oomA.oomKilled).toBe(true);
		expect(oomA.oomKillDelta).toBe(1);
		expect(oomA.fingerprintKey).toBe("worker_exit:137:oom");
		expect(oomB.fingerprintKey).toBe(oomA.fingerprintKey);
		expect(oomA.summary).toContain("code 137");
		expect(oomA.summary).toContain("signal=SIGKILL");
		expect(oomA.summary).toContain("cgroup OOM kill (+1)");
		expect(oomA.summary).toContain("peak=4.00 GiB");

		const crash = diagnoseWorkerExit({
			exitCode: 1,
			signalCode: null,
			uptimeMs: 5_000,
			previousOomKills: 2,
			cgroup: { version: "v2", currentBytes: 800 * MIB, maxBytes: 4 * GIB, oomKillEvents: 2 },
			serverMemory,
		});
		expect(crash.oomKilled).toBe(false);
		expect(crash.oomKillDelta).toBe(0);
		expect(crash.fingerprintKey).toBe("worker_exit:1");

		// A cgroup oom_kill delta from another process must not mark a non-SIGKILL worker exit as OOM-killed.
		const nonSigkillWithDelta = diagnoseWorkerExit({
			exitCode: 1,
			signalCode: null,
			uptimeMs: 12_000,
			previousOomKills: 0,
			cgroup: { version: "v2", currentBytes: 900 * MIB, maxBytes: 4 * GIB, oomKillEvents: 1 },
			serverMemory,
		});
		expect(nonSigkillWithDelta.oomKilled).toBe(false);
		expect(nonSigkillWithDelta.oomKillDelta).toBe(1);
		expect(nonSigkillWithDelta.fingerprintKey).toBe("worker_exit:1");
		expect(nonSigkillWithDelta.summary).toContain("cgroup oom_kill=+1");
		expect(nonSigkillWithDelta.summary).not.toContain("cgroup OOM kill");

		// SIGKILL without a positive cgroup oom_kill delta (e.g. external kill -9 or no cgroup stats) is not attributed to OOM.
		const sigkillNoDelta = diagnoseWorkerExit({
			exitCode: 137,
			signalCode: "SIGKILL",
			uptimeMs: 30_000,
			previousOomKills: 2,
			cgroup: { version: "v2", currentBytes: 800 * MIB, maxBytes: 4 * GIB, oomKillEvents: 2 },
			serverMemory,
		});
		expect(sigkillNoDelta.oomKilled).toBe(false);
		expect(sigkillNoDelta.oomKillDelta).toBe(0);
		expect(sigkillNoDelta.fingerprintKey).toBe("worker_exit:137");

		const sigkillNoCgroup = diagnoseWorkerExit({
			exitCode: 137,
			signalCode: "SIGKILL",
			uptimeMs: 30_000,
			serverMemory,
		});
		expect(sigkillNoCgroup.oomKilled).toBe(false);
		expect(sigkillNoCgroup.oomKillDelta).toBeUndefined();
		expect(sigkillNoCgroup.fingerprintKey).toBe("worker_exit:137");

		// Distinct exit diagnostics produce distinct monitoring fingerprints.
		const segfault = diagnoseWorkerExit({ exitCode: 139, signalCode: "SIGSEGV", uptimeMs: 1_000, serverMemory });
		const fingerprints = [oomA, crash, sigkillNoDelta, segfault].map((diag) => computeErrorFingerprint({
			source: "server",
			category: "worker_exit",
			fingerprintKey: diag.fingerprintKey,
			message: diag.summary,
		}));
		expect(new Set(fingerprints).size).toBe(4);
	});

	test("startWorkerMemoryMonitor logs periodic heartbeats and warns once per crossed RSS tier", async () => {
		let rssBytes = 400 * MIB;
		let clock = 1_000_000;
		const logs: string[] = [];
		const warnings: string[] = [];
		let reliefCalls = 0;

		const stop = startWorkerMemoryMonitor({
			checkIntervalMs: 10,
			heartbeatIntervalMs: 50,
			highRssThresholdsBytes: [768 * MIB, 1024 * MIB],
			now: () => clock,
			readMemory: () => ({
				rssBytes,
				heapTotalBytes: 100 * MIB,
				heapUsedBytes: 60 * MIB,
				externalBytes: 10 * MIB,
				arrayBuffersBytes: 5 * MIB,
			}),
			readCgroup: () => undefined,
			log: (line) => logs.push(line),
			warn: (line) => warnings.push(line),
			onHighRss: () => { reliefCalls += 1; },
		});

		try {
			// Cross first threshold (768 MiB).
			rssBytes = 800 * MIB;
			await Bun.sleep(25);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain("768.0 MiB");
			expect(reliefCalls).toBe(1);

			// Stay at 820 MiB: should not duplicate warning for same tier.
			rssBytes = 820 * MIB;
			await Bun.sleep(25);
			expect(warnings).toHaveLength(1);

			// Cross second threshold (1 GiB) and advance clock past heartbeat interval.
			rssBytes = 1100 * MIB;
			clock += 60;
			await Bun.sleep(25);
			expect(warnings).toHaveLength(2);
			expect(warnings[1]).toContain("1.00 GiB");
			expect(logs.length).toBeGreaterThanOrEqual(1);
			expect(logs[0]).toContain("[worker-memory] heartbeat:");
		} finally {
			stop();
		}
	});
});
