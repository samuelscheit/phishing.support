/**
 * Load the page's scripts again that its server refused. Cloudflare's bot
 * check can answer the scripts of a page's first load with 403 and serve the
 * same addresses to the same browser a few seconds later, reload or not
 * (namesilo.com since 2026-12-24): the server-rendered form then stands there
 * without the script that puts its captcha in. Each refused script is
 * replaced by a fresh copy, one after the other in the page's order, up to
 * `attempts` times after a pause of `pauseMs`. Returns how many scripts were
 * refused and how many still are. A page whose scripts all loaded is not
 * touched. Runs inside the page: no closures, one serializable argument.
 */
export async function loadRefusedScriptsProbe(argument: { pauseMs: number; attempts: number; scriptTimeoutMs: number }): Promise<{ refused: number; remaining: number }> {
	const statuses = new Map((performance.getEntriesByType("resource") as PerformanceResourceTiming[]).map((entry) => [entry.name, entry.responseStatus]));
	let remaining = Array.from(document.scripts).filter((script) => script.src && (statuses.get(script.src) ?? 0) >= 400);
	const refused = remaining.length;
	for (let attempt = 0; attempt < argument.attempts && remaining.length > 0; attempt++) {
		await new Promise((resolve) => setTimeout(resolve, argument.pauseMs));
		const failed: HTMLScriptElement[] = [];
		for (const script of remaining) {
			const copy = document.createElement("script");
			for (const { name, value } of Array.from(script.attributes)) copy.setAttribute(name, value);
			const loaded = await new Promise<boolean>((resolve) => {
				const timer = setTimeout(() => resolve(false), argument.scriptTimeoutMs);
				const settle = (ok: boolean) => { clearTimeout(timer); resolve(ok); };
				copy.onload = () => settle(true);
				copy.onerror = () => settle(false);
				script.replaceWith(copy);
			});
			if (!loaded) failed.push(copy);
		}
		remaining = failed;
	}
	return { refused, remaining: remaining.length };
}
