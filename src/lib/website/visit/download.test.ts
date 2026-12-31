import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { CDPSession, Page } from "rebrowser-puppeteer-core";

import { downloadFileName, interceptDownloads, isDownloadResponse, isInPageDownloadUrl } from "./download";

describe("download file names", () => {
	test("the server's name wins, then the browser's suggestion, then the URL's last segment", () => {
		expect(downloadFileName("https://h.example/x", "attachment; filename*=UTF-8''Game%20Copier.zip; filename=\"fallback.zip\"")).toBe("Game Copier.zip");
		expect(downloadFileName("https://h.example/x", "attachment; filename=\"Setup.exe\"")).toBe("Setup.exe");
		expect(downloadFileName("blob:https://h.example/uuid", undefined, "fix.ps1")).toBe("fix.ps1");
		expect(downloadFileName("https://h.example/files/Game-Copier.zip?v=2", undefined)).toBe("Game-Copier.zip");
		expect(downloadFileName("https://h.example/", undefined)).toBe("download");
		expect(downloadFileName("https://h.example/x", "attachment; filename=\"../../etc/passwd\"")).toBe(".._.._etc_passwd");
	});
});

describe("which responses are downloads", () => {
	const response = (status: number, headers: Record<string, string>) => ({ responseStatusCode: status, responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })) });

	test("an attachment, or a document that is not a page, is saved rather than shown", () => {
		expect(isDownloadResponse(response(200, { "Content-Type": "application/zip" }))).toBeTrue();
		expect(isDownloadResponse(response(200, { "content-type": "application/octet-stream" }))).toBeTrue();
		expect(isDownloadResponse(response(200, { "content-type": "text/html", "content-disposition": "attachment; filename=\"fix.hta\"" }))).toBeTrue();
	});

	test("a page, a picture, a PDF a browser shows, or a failed response is not", () => {
		expect(isDownloadResponse(response(200, { "content-type": "text/html; charset=utf-8" }))).toBeFalse();
		expect(isDownloadResponse(response(200, { "content-type": "image/png" }))).toBeFalse();
		expect(isDownloadResponse(response(200, { "content-type": "application/pdf" }))).toBeFalse();
		expect(isDownloadResponse(response(200, {}))).toBeFalse();
		expect(isDownloadResponse(response(404, { "content-type": "application/zip" }))).toBeFalse();
		expect(isDownloadResponse(response(302, { "content-type": "application/zip" }))).toBeFalse();
	});
});

describe("in-page <a download> interception (romulti.me regression)", () => {
	test("allows blob:, data:, and public http(s): download URLs while rejecting non-HTTP schemes", () => {
		expect(isInPageDownloadUrl("blob:https://multi-roblox.com/a63ecbf4")).toBeTrue();
		expect(isInPageDownloadUrl("data:application/zip;base64,UEs=")).toBeTrue();
		expect(isInPageDownloadUrl("https://romulti.me/downloads/ROMULTI%20-%20Multiple%20Roblox-1.4.106.zip")).toBeTrue();
		expect(isInPageDownloadUrl("javascript:alert(1)")).toBeFalse();
		expect(isInPageDownloadUrl("file:///etc/passwd")).toBeFalse();
	});

	test("captures https:// downloads announced via Page.downloadWillBegin (e.g. scripted <a download>) and deduplicates repeat clicks", async () => {
		const emitter = new EventEmitter();
		const session = Object.assign(emitter, {
			send: async () => ({}),
		}) as unknown as CDPSession;
		const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
		let evaluated = 0;
		const page = {
			evaluate: async () => {
				evaluated++;
				return {
					base64: zipBytes.toString("base64"),
					contentType: "application/zip",
				};
			},
		} as unknown as Page;

		let takenCalls = 0;
		const interceptor = interceptDownloads("Chrome/158", () => { takenCalls++; });
		await interceptor.attach({ targetId: "main-frame", session, page });

		const downloadUrl = "https://romulti.me/downloads/ROMULTI%20-%20Multiple%20Roblox-1.4.106.zip";
		emitter.emit("Page.downloadWillBegin", { url: downloadUrl, suggestedFilename: "Multi Roblox Account.zip" });
		emitter.emit("Page.downloadWillBegin", { url: downloadUrl, suggestedFilename: "Multi Roblox Account.zip" });
		await interceptor.settled();

		expect(evaluated).toBe(1);
		expect(takenCalls).toBe(1);
		expect(interceptor.failures()).toEqual([]);
		expect(interceptor.files()).toEqual([
			expect.objectContaining({
				url: downloadUrl,
				fileName: "Multi Roblox Account.zip",
				contentType: "application/zip",
				bytes: zipBytes,
				userAgent: "Chrome/158",
			}),
		]);
	});

	test("records an explicit download failure when an in-page http(s) download returns HTTP 404 or exceeds the size limit", async () => {
		const emitter = new EventEmitter();
		const session = Object.assign(emitter, { send: async () => ({}) }) as unknown as CDPSession;
		let call = 0;
		const page = {
			evaluate: async () => {
				call++;
				return call === 1 ? { error: "HTTP 404" } : { tooLarge: 90_000_000 };
			},
		} as unknown as Page;

		const interceptor = interceptDownloads("Chrome/158");
		await interceptor.attach({ targetId: "main-frame", session, page });
		emitter.emit("Page.downloadWillBegin", { url: "https://romulti.me/downloads/missing.zip", suggestedFilename: "missing.zip" });
		emitter.emit("Page.downloadWillBegin", { url: "https://romulti.me/downloads/huge.zip", suggestedFilename: "huge.zip" });
		await interceptor.settled();

		expect(interceptor.files()).toEqual([]);
		expect(interceptor.failures()).toEqual([
			{ url: "https://romulti.me/downloads/missing.zip", reason: "HTTP 404" },
			{ url: "https://romulti.me/downloads/huge.zip", reason: "the file is 90000000 bytes, more than the 67108864 bytes a visit reads", tooLarge: true },
		]);
	});

	test("says whether a download started, waiting for one the browser has not announced yet", async () => {
		const emitter = new EventEmitter();
		const session = Object.assign(emitter, { send: async () => ({}) }) as unknown as CDPSession;
		const page = { evaluate: async () => ({ error: "HTTP 404" }) } as unknown as Page;
		const interceptor = interceptDownloads("Chrome/158");
		await interceptor.attach({ targetId: "main-frame", session, page });

		expect(await interceptor.started(20)).toBeFalse();
		const waiting = interceptor.started(10_000);
		emitter.emit("Page.downloadWillBegin", { url: "https://rbxtool.to/shaders/Shaders.zip", suggestedFilename: "Shaders.zip" });
		expect(await waiting).toBeTrue();
		// One that started earlier is known at once, and a canceled visit does not wait.
		expect(await interceptor.started(0)).toBeTrue();
		await interceptor.settled();
		expect(await interceptDownloads("Chrome/158").started(10_000, AbortSignal.abort())).toBeFalse();
	});
});
