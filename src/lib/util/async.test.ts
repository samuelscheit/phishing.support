import { describe, expect, test } from "bun:test";

import { startPeriodicTask } from "./async";

describe("startPeriodicTask", () => {
	test("runs on interval, skips overlapping passes, reports errors without stopping, and stops cleanly", async () => {
		let concurrent = 0;
		let maxConcurrent = 0;
		let runs = 0;
		const errors: unknown[] = [];

		const stop = startPeriodicTask({
			intervalMs: 5,
			run: async () => {
				runs += 1;
				concurrent += 1;
				maxConcurrent = Math.max(maxConcurrent, concurrent);
				try {
					await new Promise((resolve) => setTimeout(resolve, 18));
					if (runs === 1) throw new Error("transient failure");
				} finally {
					concurrent -= 1;
				}
			},
			onError: (error) => errors.push(error),
		});

		await new Promise((resolve) => setTimeout(resolve, 90));
		stop();
		const countAtStop = runs;
		await new Promise((resolve) => setTimeout(resolve, 35));

		expect(countAtStop).toBeGreaterThanOrEqual(2);
		expect(maxConcurrent).toBe(1);
		expect(errors).toHaveLength(1);
		expect(runs).toBe(countAtStop);
	});

	test("supports runImmediately", async () => {
		let runs = 0;
		const stop = startPeriodicTask({
			intervalMs: 60_000,
			runImmediately: true,
			run: async () => {
				runs += 1;
			},
			onError: () => undefined,
		});
		await new Promise((resolve) => setTimeout(resolve, 15));
		stop();
		expect(runs).toBe(1);
	});
});
