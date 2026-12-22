import { describe, expect, test } from "bun:test";

import type { WebsiteNavigationHop } from "../types";
import { buildWebsiteClassificationInput } from "../analysis/classification";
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

	test("falls back safely to the actual hop reference when contentCaptured matches 0 hops for archive.url", () => {
		// Same URL present, but contentCaptured was cleared on every hop.
		const sameUrlOnly = [
			hop(0, "https://short.example/go", { status: 302, redirectTo: URL_ }),
			hop(1, URL_, { contentCaptured: false }),
			hop(2, URL_, { contentCaptured: false }),
		];
		expect(capturedArchiveHop({ url: URL_, navigationHops: sameUrlOnly })).toBe(sameUrlOnly[2]!);

		// SPA changed document URL (e.g. fragment/pushState) after network load of root hop.
		const capturedOtherUrl = [
			hop(0, URL_, { contentCaptured: true }),
		];
		expect(capturedArchiveHop({ url: `${URL_}#play`, navigationHops: capturedOtherUrl })).toBe(capturedOtherUrl[0]!);

		// Neither captured nor exact URL match, but non-empty chain.
		const uncapturedOther = [hop(0, "https://back4blood2.com/init", { status: 200, contentCaptured: false })];
		expect(capturedArchiveHop({ url: URL_, navigationHops: uncapturedOther })).toBe(uncapturedOther[0]!);
	});

	test("throws only when navigationHops is empty", () => {
		expect(() => capturedArchiveHop({ url: URL_, navigationHops: [] })).toThrow("at least one navigation hop");
	});
});

describe("reportableWebsiteHop and full classification/reporting binding chain", () => {
	test("capturedArchiveHop -> buildWebsiteClassificationInput -> reportableWebsiteHop agree across duplicate, uncaptured, and fragment-normalized hops", () => {
		const url = "https://back4blood2.com/download";
		const cases = [
			{
				label: "duplicate captured hops",
				archiveUrl: url,
				hops: [hop(0, url, { contentCaptured: true }), hop(1, url, { contentCaptured: true })],
				expectedIndex: 1,
			},
			{
				label: "uncaptured same-URL hop",
				archiveUrl: url,
				hops: [hop(0, "https://short.example/go", { status: 302, redirectTo: url }), hop(1, url, { contentCaptured: false })],
				expectedIndex: 1,
			},
			{
				label: "fragment-normalized archive URL",
				archiveUrl: `${url}#start`,
				hops: [hop(0, url, { contentCaptured: true })],
				expectedIndex: 0,
			},
		];

		for (const item of cases) {
			const archive = {
				requestedUrl: item.hops[0]!.url,
				url: item.archiveUrl,
				hostname: new URL(item.archiveUrl).hostname,
				navigationHops: item.hops,
				html: Buffer.from("<html><body><h1>Download installer</h1></body></html>"),
				text: Buffer.from("Download installer"),
			};
			const boundHop = capturedArchiveHop(archive);
			expect(boundHop).toBe(item.hops[item.expectedIndex]!);
			// Classification accepts the exact hop chosen by `capturedArchiveHop`.
			expect(() => buildWebsiteClassificationInput(boundHop, archive)).not.toThrow();
			// Reporting resolves the exact same hop.
			const assessments = item.hops.map((h) => ({
				hopIndex: h.index,
				judgedHopIndex: boundHop.index,
				finding: "malware" as const,
				evidenceQuote: "Download installer",
			}));
			expect(reportableWebsiteHop(item.hops, assessments, archive)).toBe(boundHop);
		}

		// A non-canonical redirect hop is still rejected by classification.
		const redirectHops = [
			hop(0, "https://short.example/go", { status: 302, redirectTo: url, contentCaptured: false }),
			hop(1, url, { contentCaptured: true }),
		];
		const redirectArchive = {
			requestedUrl: redirectHops[0]!.url,
			url,
			hostname: new URL(url).hostname,
			navigationHops: redirectHops,
			html: Buffer.from("<html><body><h1>Download installer</h1></body></html>"),
			text: Buffer.from("Download installer"),
		};
		expect(() => buildWebsiteClassificationInput(redirectHops[0]!, redirectArchive)).toThrow("exact navigation hop");
	});
});
