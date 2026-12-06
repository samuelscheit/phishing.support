import { describe, expect, test } from "bun:test";

import { spacedTurns } from "./spacing";

describe("spacedTurns", () => {
	test("turns come one interval apart, in the order asked, however many callers wait at once", async () => {
		const turn = spacedTurns(40);
		const started = Date.now();
		const at: number[] = [];
		await Promise.all([0, 1, 2].map(async (index) => {
			await turn();
			at[index] = Date.now() - started;
		}));
		expect(at[0]!).toBeLessThan(30);
		expect(at[1]!).toBeGreaterThanOrEqual(35);
		expect(at[2]!).toBeGreaterThanOrEqual(75);
	});

	test("a cancelled wait gives up its turn with the signal's reason", async () => {
		const turn = spacedTurns(10_000);
		await turn();
		const controller = new AbortController();
		const waiting = turn(controller.signal);
		controller.abort(new Error("job deadline"));
		await expect(waiting).rejects.toThrow("job deadline");
	});
});
