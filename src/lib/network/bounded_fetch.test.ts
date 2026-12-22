import { describe, expect, test } from "bun:test";
import { fetchJson, fetchText, readResponseBody, RequestStatusError, RequestTimeoutError, retryWithTimeout } from "./bounded_fetch";
import { serviceUserAgent } from "./service_identity";

describe("bounded network requests", () => {
	test("times out an HTTP client that ignores abort and retries it", async () => {
		let calls = 0;
		await expect(fetchJson("https://rdap.example.test/domain/example.test", { method: "GET" }, {
			attempts: 2,
			timeoutMs: 5,
			retryDelayMs: 0,
			fetch: async () => {
				calls++;
				return new Promise<Response>(() => undefined);
			},
		})).rejects.toBeInstanceOf(RequestTimeoutError);
		expect(calls).toBe(2);
	});

	test("retries a stalled DNS operation and returns its eventual result", async () => {
		let calls = 0;
		await expect(retryWithTimeout(async () => {
			calls++;
			if (calls === 1) return new Promise<string>(() => undefined);
			return "ok";
		}, { label: "DNS A lookup", timeoutMs: 5, attempts: 2, retryDelayMs: 0 })).resolves.toBe("ok");
		expect(calls).toBe(2);
	});

	test("reads a text document within its size limit and answers 404 as absent", async () => {
		const options = (body: string, status = 200) => ({ attempts: 1, maxResponseBytes: 16, fetch: async () => new Response(body, { status }) });
		expect(await fetchText("https://list.example.test/top", {}, options("1,x.com\n2,a.b"))).toBe("1,x.com\n2,a.b");
		expect(await fetchText("https://list.example.test/top", {}, options("", 404))).toBeUndefined();
		await expect(fetchText("https://list.example.test/top", {}, options("x".repeat(17)))).rejects.toThrow("size limit");
		await expect(fetchText("https://list.example.test/top", {}, options("down", 503))).rejects.toBeInstanceOf(RequestStatusError);
	});

	test("asks every service as the service, on every attempt, replacing a User-Agent the caller set", async () => {
		const sent: Array<Headers> = [];
		const fetch = async (_url: string | URL, init?: RequestInit) => {
			sent.push(new Headers(init?.headers));
			return sent.length === 1 ? new Response("busy", { status: 503 }) : Response.json({ ok: true });
		};
		expect(await fetchJson<unknown>("https://rdap.example.test/x", { headers: { Accept: "application/json", "User-Agent": "phishing.support-campaigns/1.0" } }, { attempts: 2, retryDelayMs: 0, fetch })).toEqual({ ok: true });
		expect(sent.map((headers) => headers.get("user-agent"))).toEqual([serviceUserAgent, serviceUserAgent]);
		expect(sent.every((headers) => headers.get("accept") === "application/json")).toBeTrue();
		await fetchText("https://list.example.test/top", {}, { attempts: 1, fetch });
		expect(sent.at(-1)!.get("user-agent")).toBe(serviceUserAgent);
	});

	test("still rejects a JSON body that does not parse once its attempts are spent", async () => {
		let calls = 0;
		await expect(fetchJson("https://rdap.example.test/x", {}, { attempts: 3, retryDelayMs: 0, fetch: async () => { calls++; return new Response("<html>"); } }))
			.rejects.toThrow("was not valid JSON");
		expect(calls).toBe(3);
	});

	test("cancels unconsumed response bodies on 404, non-2xx, and content-length overflow", async () => {
		const cancelled: string[] = [];
		const makeResponse = (label: string, status: number, headers?: Record<string, string>) => {
			const body = new ReadableStream<Uint8Array>({
				pull() {
					return new Promise(() => undefined);
				},
				cancel() {
					cancelled.push(label);
				},
			});
			return new Response(body, { status, headers });
		};

		expect(await fetchText("https://example.test/missing", {}, { attempts: 1, fetch: async () => makeResponse("404", 404) })).toBeUndefined();
		await expect(fetchText("https://example.test/err", {}, { attempts: 1, fetch: async () => makeResponse("503", 503) })).rejects.toBeInstanceOf(RequestStatusError);
		await expect(fetchText("https://example.test/huge", {}, { attempts: 1, maxResponseBytes: 16, fetch: async () => makeResponse("huge", 200, { "content-length": "9999" }) })).rejects.toThrow("size limit");
		expect(cancelled).toEqual(["404", "503", "huge"]);
	});

	test("copies chunks when a ReadableStream reuses one backing buffer across pulls", async () => {
		const shared = new Uint8Array(1);
		const sequence = [0x01, 0x02, 0x03];
		let index = 0;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (index >= sequence.length) {
					controller.close();
					return;
				}
				shared[0] = sequence[index++]!;
				controller.enqueue(shared);
			},
		}, { highWaterMark: 0 });
		const body = await readResponseBody(new Response(stream), 16);
		expect(Array.from(body)).toEqual([0x01, 0x02, 0x03]);

		// Also verify subviews over a larger reusable buffer preserve distinct text chunks.
		const backing = new Uint8Array(8);
		const encoder = new TextEncoder();
		const parts = ["ab", "cd", "ef"];
		let partIndex = 0;
		const textStream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (partIndex >= parts.length) {
					controller.close();
					return;
				}
				const encoded = encoder.encode(parts[partIndex++]!);
				backing.set(encoded, 2);
				controller.enqueue(backing.subarray(2, 2 + encoded.byteLength));
			},
		}, { highWaterMark: 0 });
		const text = await fetchText("https://example.test/reused", {}, {
			attempts: 1,
			maxResponseBytes: 16,
			fetch: async () => new Response(textStream),
		});
		expect(text).toBe("abcdef");

		// Node/Bun Buffer.prototype.slice() returns a shared view rather than a copy; ensure reused Buffers are copied too.
		const sharedBuffer = Buffer.alloc(1);
		let bufIndex = 0;
		const bufferStream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (bufIndex >= sequence.length) {
					controller.close();
					return;
				}
				sharedBuffer[0] = sequence[bufIndex++]!;
				controller.enqueue(sharedBuffer);
			},
		}, { highWaterMark: 0 });
		const bufferBody = await readResponseBody(new Response(bufferStream), 16);
		expect(Array.from(bufferBody)).toEqual([0x01, 0x02, 0x03]);
	});
});
