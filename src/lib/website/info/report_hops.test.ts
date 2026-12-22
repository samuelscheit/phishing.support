import { describe, expect, test } from "bun:test";

import type { WebsiteNavigationHop } from "../types";
import { buildWebsiteClassificationInput } from "../analysis/classification";
import { canonicalCapturedHop, capturedArchiveHop, reportableWebsiteHop } from "./report_hops";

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

	test("falls back only to a same-URL non-redirect hop and refuses unrelated cross-origin or uncaptured redirect hops", () => {
		// Same URL present with contentCaptured=false (non-redirect): binds deterministically to the last matching hop.
		const sameUrlOnly = [
			hop(0, "https://short.example/go", { status: 302, redirectTo: URL_ }),
			hop(1, URL_, { contentCaptured: false }),
			hop(2, URL_, { contentCaptured: false }),
		];
		expect(capturedArchiveHop({ url: URL_, navigationHops: sameUrlOnly })).toBe(sameUrlOnly[2]!);

		// Different-URL / cross-origin hop must NEVER be bound to another site's archive.
		const crossOrigin = [hop(0, "https://other-site.example/", { contentCaptured: true })];
		expect(canonicalCapturedHop(crossOrigin, URL_)).toBeUndefined();
		expect(() => capturedArchiveHop({ url: URL_, navigationHops: crossOrigin })).toThrow(`matching ${URL_}`);

		// Uncaptured 302 redirect hop (even with matching URL) must NEVER be bound as the captured document.
		const uncapturedRedirect = [
			hop(0, URL_, { status: 302, redirectTo: "https://elsewhere.example/", contentCaptured: false }),
			hop(1, "https://elsewhere.example/", { contentCaptured: true }),
		];
		expect(canonicalCapturedHop(uncapturedRedirect, URL_)).toBeUndefined();
		expect(() => capturedArchiveHop({ url: URL_, navigationHops: uncapturedRedirect })).toThrow(`matching ${URL_}`);
		// A captured redirect hop (with redirectTo set) must NEVER win over a non-redirect destination hop or bind on its own.
		const capturedRedirectAndDest = [
			hop(0, URL_, { status: 200, contentCaptured: false }),
			hop(1, URL_, { status: 302, redirectTo: "https://elsewhere.example/", contentCaptured: true }),
		];
		expect(canonicalCapturedHop(capturedRedirectAndDest, URL_)).toBe(capturedRedirectAndDest[0]!);
		const capturedRedirectOnly = [
			hop(0, URL_, { status: 302, redirectTo: "https://elsewhere.example/", contentCaptured: true }),
		];
		expect(canonicalCapturedHop(capturedRedirectOnly, URL_)).toBeUndefined();
	});

	test("throws when navigationHops is empty", () => {
		expect(() => capturedArchiveHop({ url: URL_, navigationHops: [] })).toThrow(`matching ${URL_}`);
	});
});

describe("reportableWebsiteHop and full classification/reporting binding chain", () => {
	test("capturedArchiveHop -> buildWebsiteClassificationInput -> reportableWebsiteHop agree across duplicate and uncaptured same-URL hops, and reject non-canonical duplicates", () => {
		const url = "https://back4blood2.com/download";
		const cases = [
			{
				label: "duplicate captured hops",
				archiveUrl: url,
				hops: [hop(0, url, { contentCaptured: true }), hop(1, url, { contentCaptured: true })],
				expectedIndex: 1,
			},
			{
				label: "uncaptured same-URL non-redirect hop",
				archiveUrl: url,
				hops: [hop(0, "https://short.example/go", { status: 302, redirectTo: url }), hop(1, url, { contentCaptured: false })],
				expectedIndex: 1,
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
			// Classification accepts the exact canonical hop chosen by `capturedArchiveHop`.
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

		// Non-canonical duplicate captured hop (index 0 when index 1 is canonical) is rejected by classification.
		const duplicateHops = [
			hop(0, url, { contentCaptured: true }),
			hop(1, url, { contentCaptured: true }),
		];
		const duplicateArchive = {
			requestedUrl: url,
			url,
			hostname: new URL(url).hostname,
			navigationHops: duplicateHops,
			html: Buffer.from("<html><body><h1>Download installer</h1></body></html>"),
			text: Buffer.from("Download installer"),
		};
		expect(() => buildWebsiteClassificationInput(duplicateHops[0]!, duplicateArchive)).toThrow("exact navigation hop");

		// A non-canonical redirect hop and an unrelated cross-origin archive are rejected by both classification and reporting.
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
		expect(reportableWebsiteHop(redirectHops, [{ hopIndex: 0, judgedHopIndex: 0, finding: "malware", evidenceQuote: "Download installer" }], { url: "https://short.example/go", text: Buffer.from("Download installer") })).toBeUndefined();
	});
});
