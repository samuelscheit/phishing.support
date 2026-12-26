import { expect, test } from "bun:test";

import { reviewClock } from "./review_time";

test("review time excludes hidden periods, inactivity after a minute, and time before the initial interaction", () => {
	const clock = reviewClock();
	clock.resume();
	clock.interact(35_000);
	clock.pause(45_000);
	clock.interact(600_000);
	clock.resume();
	clock.interact(810_000);
	clock.interact(980_000);
	expect(clock.elapsed(990_000)).toBe(80_000);
	clock.pause(990_000);
	expect(clock.elapsed(1_200_000)).toBe(80_000);
});
