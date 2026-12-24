import { describe, expect, test } from "bun:test";

import { loadRefusedScriptsProbe } from "./refused_scripts";

type FakeScript = { src: string; attributes: Array<{ name: string; value: string }>; setAttribute(name: string, value: string): void; replaceWith(copy: FakeScript): void; onload?: () => void; onerror?: () => void };
/** What the server answers a script when it is loaded again. */
type Answer = "loads" | "refused" | "never answers";

/** Runs the probe on a page whose scripts first answered `first` and, loaded again, answer `again` in turn. */
async function run(first: Record<string, number | undefined>, again: Record<string, Answer[]> = {}, argument: Partial<Parameters<typeof loadRefusedScriptsProbe>[0]> = {}) {
	const loads: string[] = [];
	let scripts: FakeScript[] = [];
	const element = (): FakeScript => {
		const script: FakeScript = {
			src: "",
			attributes: [],
			setAttribute(name, value) {
				script.attributes.push({ name, value });
				if (name === "src") script.src = value;
			},
			replaceWith(copy) {
				scripts = scripts.map((entry) => (entry === script ? copy : entry));
				loads.push(copy.src);
				const answer = again[copy.src]?.shift() ?? "loads";
				if (answer !== "never answers") setTimeout(() => (answer === "loads" ? copy.onload : copy.onerror)?.(), 1);
			},
		};
		return script;
	};
	for (const src of Object.keys(first)) {
		const script = element();
		script.setAttribute("defer", "");
		script.setAttribute("src", src);
		scripts.push(script);
	}
	const scoped = globalThis as unknown as Record<string, unknown>;
	const saved = { document: scoped.document, performance: scoped.performance };
	scoped.document = { get scripts() { return scripts; }, createElement: element };
	scoped.performance = { getEntriesByType: () => Object.entries(first).filter(([, status]) => status !== undefined).map(([name, responseStatus]) => ({ name, responseStatus })) };
	try {
		return { result: await loadRefusedScriptsProbe({ pauseMs: 1, attempts: 3, scriptTimeoutMs: 20, ...argument }), loads, scripts };
	} finally {
		scoped.document = saved.document;
		scoped.performance = saved.performance;
	}
}

const A = "https://www.namesilo.com/spa/a.js";
const B = "https://www.namesilo.com/spa/b.js";
const C = "https://static.example/c.js";

describe("loadRefusedScriptsProbe", () => {
	test("loads only the refused scripts again, in the page's order and with their attributes", async () => {
		const { result, loads, scripts } = await run({ [A]: 403, [C]: 200, [B]: 503 });
		expect(result).toEqual({ refused: 2, remaining: 0 });
		expect(loads).toEqual([A, B]);
		expect(scripts.map(({ src }) => src)).toEqual([A, C, B]);
		expect(scripts[0]!.attributes).toEqual([{ name: "defer", value: "" }, { name: "src", value: A }]);
	});

	test("does not touch a page whose scripts all loaded, or whose answers the browser does not tell", async () => {
		expect(await run({ [A]: 200, [B]: 304, [C]: 0 })).toMatchObject({ result: { refused: 0, remaining: 0 }, loads: [] });
		expect(await run({ [A]: undefined })).toMatchObject({ result: { refused: 0, remaining: 0 }, loads: [] });
		expect(await run({})).toMatchObject({ result: { refused: 0, remaining: 0 }, loads: [] });
	});

	test("tries again only what is refused again, and gives up after its attempts", async () => {
		expect(await run({ [A]: 403, [B]: 403 }, { [A]: ["loads"], [B]: ["refused", "loads"] })).toMatchObject({ result: { refused: 2, remaining: 0 }, loads: [A, B, B] });
		expect(await run({ [A]: 403 }, { [A]: ["refused", "refused", "refused"] })).toMatchObject({ result: { refused: 1, remaining: 1 }, loads: [A, A, A] });
	});

	test("a script that never answers does not hold the page up", async () => {
		expect(await run({ [A]: 403, [B]: 403 }, { [A]: ["never answers", "never answers"] }, { attempts: 2 })).toMatchObject({ result: { refused: 2, remaining: 1 }, loads: [A, B, A] });
	});
});
