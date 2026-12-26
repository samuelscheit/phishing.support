import { useEffect, useState } from "react";
import { MINUTE_MS } from "@/lib/util/date_time";

/** Approximate active review, not wall-clock waiting time. Start with the
 * first interaction, ignore the background and cap gaps between inputs.
 * No interaction details are retained or transmitted. */
export function reviewClock() {
	let visible = false;
	let last: number | undefined;
	let total = 0;
	const elapsed = (now: number) => total + (last === undefined ? 0 : Math.min(MINUTE_MS, Math.max(0, now - last)));
	return {
		resume() {
			visible = true;
		},
		interact(now: number) {
			if (!visible) return;
			total = elapsed(now);
			last = now;
		},
		pause(now: number) {
			total = elapsed(now);
			last = undefined;
			visible = false;
		},
		elapsed,
	};
}

export function useReviewTime(selected: boolean) {
	const [clock] = useState(reviewClock);
	useEffect(() => {
		if (!selected) return;
		const visibility = () => {
			if (document.hidden || !document.hasFocus()) clock.pause(performance.now());
			else clock.resume();
		};
		visibility();
		document.addEventListener("visibilitychange", visibility);
		window.addEventListener("focus", visibility);
		window.addEventListener("blur", visibility);
		return () => {
			clock.pause(performance.now());
			document.removeEventListener("visibilitychange", visibility);
			window.removeEventListener("focus", visibility);
			window.removeEventListener("blur", visibility);
		};
	}, [selected, clock]);
	return {
		interact: () => clock.interact(performance.now()),
		activeMs: () => Math.round(clock.elapsed(performance.now())),
	};
}
