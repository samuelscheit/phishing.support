import { describe, expect, test } from "bun:test";

import type { WebsiteNavigationHop } from "../types";
import { capturedArchiveHop, reportableWebsiteHop } from "./report_hops";

const hop = (index: number, url: string, overrides: Partial<WebsiteNavigationHop> = {}): WebsiteNavigationHop => ({
	index,
	url,
	hostname: new URL(url).hostname,
	status: 200,
	contentType: "text/html",
	contentCaptured: false,
	...overrides,
});

describe("capturedArchiveHop", () => {
	const URL_ = "https://back4blood2.com/";

	test("returns the single exact captured hop in the normal case", () => {
		const hops = [
			hop(0, "https://short.example/go", { status: 302, redirectTo: URL_ }),
			hop(1, URL_, { contentCaptured: true }),
		];
		expect(capturedArchiveHop({ url: URL_, navigationHops: hops })).toEqual(hops[1]!);
	});

	test("picks the last matching hop deterministically when multiple hops share archive.url and contentCaptured", () => {
		const hops = [
			hop(0, URL_, { contentCaptured: true, status: 200 }),
			hop(1, URL_, { status: 302, redirectTo: URL_, contentCaptured: false }),
			hop(2, URL_, { contentCaptured: true, status: 200 }),
		];
		expect(capturedArchiveHop({ url: URL_, navigationHops: hops })).toEqual(hops[2]!);
	});

	test("falls back safely when contentCaptured matches 0 hops for archive.url", () => {
		// Same URL present, but contentCaptured was cleared on every hop.
		const sameUrlOnly = [
			hop(0, "https://short.example/go", { status: 302, redirectTo: URL_ }),
			hop(1, URL_, { contentCaptured: false }),
			hop(2, URL_, { contentCaptured: false }),
		];
		expect(capturedArchiveHop({ url: URL_, navigationHops: sameUrlOnly })).toEqual({ ...sameUrlOnly[2]!, contentCaptured: true });

		// SPA changed document URL (e.g. fragment/pushState) after network load of root hop.
		const capturedOtherUrl = [
			hop(0, URL_, { contentCaptured: true }),
		];
		expect(capturedArchiveHop({ url: `${URL_}#play`, navigationHops: capturedOtherUrl })).toEqual(capturedOtherUrl[0]!);

		// Neither captured nor exact URL match, but non-empty chain.
		const uncapturedOther = [hop(0, "https://back4blood2.com/init", { status: 200, contentCaptured: false })];
		expect(capturedArchiveHop({ url: URL_, navigationHops: uncapturedOther })).toEqual({ ...uncapturedOther[0]!, contentCaptured: true });
	});

	test("throws only when navigationHops is empty", () => {
		expect(() => capturedArchiveHop({ url: URL_, navigationHops: [] })).toThrow("at least one navigation hop");
	});
});

describe("reportableWebsiteHop", () => {
	test("binds to the last matching captured hop consistently with capturedArchiveHop", () => {
		const url = "https://back4blood2.com/download";
		const hops = [
			hop(0, url, { contentCaptured: true }),
			hop(1, url, { contentCaptured: true }),
		];
		const assessments = [
			{ hopIndex: 0, judgedHopIndex: 1, finding: "malware" as const, evidenceQuote: "Download installer" },
			{ hopIndex: 1, judgedHopIndex: 1, finding: "malware" as const, evidenceQuote: "Download installer" },
		];
		expect(reportableWebsiteHop(hops, assessments, { url, text: Buffer.from("Download installer") })).toEqual(hops[1]!);
	});
});
