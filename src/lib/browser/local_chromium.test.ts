import { describe, expect, test } from "bun:test";
import { join } from "node:path";

// Each run resolves the browser with the environment a clean checkout would have.
function checkFixtureBrowser(environment: Record<string, string>) {
	const result = Bun.spawnSync([
		process.execPath, "--no-env-file", "--no-install", "-e",
		'import { chromiumAvailable } from "./src/lib/browser/task/test_helpers"; console.log(chromiumAvailable);',
	], { env: { ...process.env, CI: "false", PHISHING_TEST_CHROMIUM: "", PLAYWRIGHT_BROWSERS_PATH: join(import.meta.dir, "absent-browser-cache"), ...environment } });
	return { code: result.exitCode, output: result.stdout.toString().trim(), error: result.stderr.toString() };
}

describe("browser fixture prerequisites", () => {
	test("CI fails with setup instructions when the pinned browser is missing", () => {
		const result = checkFixtureBrowser({ CI: "true" });
		expect(result.code).not.toBe(0);
		expect(result.error).toContain("PHISHING_TEST_CHROMIUM");
		expect(result.error).toContain("patchright install chromium");
	}, 30_000);

	test("an explicit but unusable executable fails locally instead of skipping the suite", () => {
		const result = checkFixtureBrowser({ PHISHING_TEST_CHROMIUM: import.meta.path });
		expect(result.code).not.toBe(0);
		expect(result.error).toContain(import.meta.path);
	}, 30_000);

	test("an unconfigured local run can skip the browser cases", () => {
		expect(checkFixtureBrowser({})).toMatchObject({ code: 0, output: "false" });
	}, 30_000);

	test("CI can use a supplied executable outside the pinned cache", () => {
		expect(checkFixtureBrowser({ CI: "true", PHISHING_TEST_CHROMIUM: process.execPath })).toMatchObject({ code: 0, output: "true" });
	}, 30_000);
});
