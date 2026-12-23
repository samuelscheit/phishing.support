import { describe, expect, test } from "bun:test";

import type { BrowserFormOptions } from "./kit/browser_form";
import { dynadotFormOpener } from "./dynadot/submission";
import { globalDomainGroupFormOpener } from "./globaldomaingroup/submission";
import { newfoldFormOpener } from "./newfold/submission";
import { publicDomainRegistryFormOpener } from "./publicdomainregistry/submission";
import { solveTucowsCaptcha } from "./tucows/submission";

/**
 * Turnstile and Cloudflare's managed challenge refuse the server IP, so each
 * form behind them must open on the residential exit.
 */
describe("forms behind a Cloudflare challenge open on the residential exit", () => {
	for (const [operation, open] of [
		["dynadot-report", (dependencies) => dynadotFormOpener(dependencies)(undefined)],
		["globaldomaingroup-report", (dependencies) => globalDomainGroupFormOpener(dependencies)(undefined)],
		["newfold-report", (dependencies) => newfoldFormOpener(dependencies)(undefined)],
		["publicdomainregistry-report", (dependencies) => publicDomainRegistryFormOpener(dependencies)(undefined)],
		["tucows-report", (dependencies) => solveTucowsCaptcha(undefined, dependencies)],
	] as const satisfies readonly (readonly [string, (dependencies: { acquire: (options: BrowserFormOptions) => Promise<never> }) => Promise<unknown>])[]) {
		test(operation, async () => {
			const leased: BrowserFormOptions[] = [];
			await expect(open({ acquire: async (options) => { leased.push(options); throw new Error("no browser in tests"); } })).rejects.toThrow("no browser in tests");
			expect(leased.map(({ operation, egress }) => ({ operation, egress }))).toEqual([{ operation, egress: "residential" }]);
		});
	}
});
