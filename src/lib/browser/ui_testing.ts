import { afterAll, beforeAll, describe, expect } from "bun:test";
import { join, relative } from "node:path";
import type { Browser, Page } from "patchright";
import { chromiumAvailable, launchTestPatchright } from "./task/test_helpers";

export const describeInChromium = describe.skipIf(!chromiumAvailable);

async function fixtureCss() {
	const [{ default: postcss }, { default: tailwind }] = await Promise.all([import("postcss"), import("@tailwindcss/postcss")]);
	const from = join(import.meta.dir, "../../app/globals.css");
	return (await postcss([tailwind()]).process(await Bun.file(from).text(), { from })).css;
}

let styles: Promise<string> | undefined;
let shotNumber = 0;

/**
 * Render a default-exported React fixture with the project's CSS and Next router.
 * Each test owns a new browser context. Requests are intercepted in memory or
 * aborted, including requests triggered by a fixture before the test runs.
 */
export function useBrowserFixture(directory: string, source: string) {
	let browser: Browser;
	let script: string;
	let css: string;
	beforeAll(async () => {
		const entrypoint = join(directory, "fixture-root.tsx");
		const [result, stylesheet] = await Promise.all([Bun.build({
			entrypoints: [entrypoint],
			files: {
				[join(directory, "fixture.tsx")]: source,
				[entrypoint]: `
					import { createRoot } from "react-dom/client";
					import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
					import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
					import Fixture from "./fixture.tsx";
					const router = {
						push: href => history.pushState(null, "", href),
						replace: href => history.replaceState(null, "", href),
						refresh: () => dispatchEvent(new Event("router:refresh")),
						prefetch: () => {},
					};
					createRoot(document.querySelector("main")).render(
						<AppRouterContext.Provider value={router}>
							<PathnameContext.Provider value={location.pathname}><Fixture /></PathnameContext.Provider>
						</AppRouterContext.Provider>
					);
				`,
			},
			target: "browser",
			minify: true,
			define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": "{}" },
		}), styles ??= fixtureCss()]);
		css = stylesheet;
		script = await result.outputs[0]!.text();
		browser = await launchTestPatchright();
	}, 30_000);
	afterAll(async () => await browser?.close());

	return async function render(run: (page: Page) => Promise<void>, path = "/") {
		const page = await browser.newPage({ viewport: { width: 360, height: 760 }, hasTouch: true });
		page.setDefaultTimeout(3_000);
		const errors: Error[] = [];
		page.on("pageerror", (error) => errors.push(error));
		await page.route("**/*", (route) => route.request().resourceType() === "document"
			? route.fulfill({ contentType: "text/html", body: '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><main></main>' })
			: route.abort());
		try {
			await page.goto(new URL(path, "http://localhost/").href);
			await page.addStyleTag({ content: css });
			await page.addScriptTag({ content: script });
			expect(errors).toEqual([]);
			await run(page);
			expect(errors).toEqual([]);
			const shots = process.env.PHISHING_UI_TEST_SHOTS;
			if (shots) {
				const name = relative(process.cwd(), directory).replace(/[^a-z0-9]+/gi, "-");
				await page.screenshot({ path: join(shots, `${name}-${++shotNumber}.png`), fullPage: true, animations: "disabled" });
			}
		} finally {
			await page.close();
		}
	};
}
