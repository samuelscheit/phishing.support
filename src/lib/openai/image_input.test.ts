import { afterEach, describe, expect, test } from "bun:test";
import sharp from "sharp";

import { getOpenAIClient } from "./client";
import { fitModelImage, fitRequestImages, MAX_MODEL_IMAGE_BASE64, MAX_MODEL_IMAGE_SIDE } from "./image_input";

type Rgb = { r: number; g: number; b: number };
const RED: Rgb = { r: 255, g: 0, b: 0 };
const BLUE: Rgb = { r: 0, g: 0, b: 255 };

/** A screenshot whose top `split` rows are red and whose rest is blue. */
async function screenshot(width: number, height: number, split = height): Promise<Buffer> {
	const page = sharp({ create: { width, height, channels: 3, background: BLUE } });
	return page.composite([{ input: { create: { width, height: split, channels: 3, background: RED } }, top: 0, left: 0 }]).png().toBuffer();
}

/** A picture no encoder can shrink much: every pixel is random. */
async function noise(width: number, height: number): Promise<Buffer> {
	const raw = Buffer.alloc(width * height * 3);
	for (let offset = 0; offset < raw.length; offset += 65_536) crypto.getRandomValues(raw.subarray(offset, Math.min(raw.length, offset + 65_536)));
	return sharp(raw, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
}

const dataUrl = (image: Buffer, mimeType = "image/png") => `data:${mimeType};base64,${image.toString("base64")}`;
const bytesOf = (url: string) => Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
const sizeOf = async (url: string) => {
	const { width, height } = await sharp(bytesOf(url)).metadata();
	return { width, height };
};

describe("fitModelImage", () => {
	test("leaves a picture within the limits as it is, up to the limit itself", async () => {
		for (const [width, height] of [[1280, 720], [10, MAX_MODEL_IMAGE_SIDE], [MAX_MODEL_IMAGE_SIDE, 10]] as const) {
			const url = dataUrl(await screenshot(width, height));
			expect(await fitModelImage(url)).toBe(url);
		}
	});

	test("cuts a page taller than the limit to its top at full scale, so its text stays readable (#90)", async () => {
		const fitted = await fitModelImage(dataUrl(await screenshot(64, MAX_MODEL_IMAGE_SIDE + 1, MAX_MODEL_IMAGE_SIDE)));
		expect(await sizeOf(fitted)).toEqual({ width: 64, height: MAX_MODEL_IMAGE_SIDE });
		// The kept part is the top: the blue row below the limit is the one that went.
		const { dominant } = await sharp(bytesOf(fitted)).stats();
		expect(dominant.r).toBeGreaterThan(dominant.b);
		const last = await sharp(bytesOf(fitted)).extract({ left: 0, top: MAX_MODEL_IMAGE_SIDE - 1, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
		expect([...last]).toEqual([255, 0, 0]);
	});

	test("cuts a picture wider than the limit to its left part, and one too large both ways on both sides", async () => {
		expect(await sizeOf(await fitModelImage(dataUrl(await screenshot(MAX_MODEL_IMAGE_SIDE + 500, 20))))).toEqual({ width: MAX_MODEL_IMAGE_SIDE, height: 20 });
		expect(await sizeOf(await fitModelImage(dataUrl(await screenshot(MAX_MODEL_IMAGE_SIDE + 1, MAX_MODEL_IMAGE_SIDE + 1))))).toEqual({ width: MAX_MODEL_IMAGE_SIDE, height: MAX_MODEL_IMAGE_SIDE });
	});

	test("re-encodes a picture whose base64 text is too long, keeping its size in pixels", async () => {
		const image = await noise(1_700, 1_600);
		const url = dataUrl(image);
		expect(image.toString("base64").length).toBeGreaterThan(MAX_MODEL_IMAGE_BASE64);
		const fitted = await fitModelImage(url);
		expect(fitted.startsWith("data:image/webp;base64,")).toBe(true);
		expect(fitted.length - fitted.indexOf(",") - 1).toBeLessThanOrEqual(MAX_MODEL_IMAGE_BASE64);
		expect(await sizeOf(fitted)).toEqual({ width: 1_700, height: 1_600 });
	});

	test("keeps what it cannot read or does not hold: a remote address, a file that is no picture, an empty one", async () => {
		for (const url of ["https://cdn.example/x.png", dataUrl(Buffer.from("no picture")), "data:image/png;base64,", "data:image/png,plain", ""]) {
			expect(await fitModelImage(url)).toBe(url);
		}
	});

	test("reads other formats too", async () => {
		const webp = await sharp({ create: { width: 20, height: MAX_MODEL_IMAGE_SIDE + 100, channels: 3, background: RED } }).webp().toBuffer();
		expect(await sizeOf(await fitModelImage(dataUrl(webp, "image/webp")))).toEqual({ width: 20, height: MAX_MODEL_IMAGE_SIDE });
	});
});

describe("fitRequestImages", () => {
	test("fits every picture of a request, those a tool returned included, and changes nothing else", async () => {
		const tall = dataUrl(await screenshot(16, MAX_MODEL_IMAGE_SIDE + 10));
		const small = dataUrl(await screenshot(16, 16));
		const body = {
			model: "m",
			stream: true,
			input: [
				{ role: "system", content: "Judge the page." },
				{ role: "user", content: [{ type: "input_text", text: tall }, { type: "input_image", detail: "high", image_url: tall }, { type: "input_image", detail: "high", image_url: small }] },
				{ type: "function_call_output", call_id: "c1", output: [{ type: "input_image", image_url: tall }] },
			],
		};
		const before = structuredClone(body);
		const fitted = await fitRequestImages(body) as typeof body;
		const user = fitted.input[1]!.content as Array<{ image_url?: string; text?: string; detail?: string }>;
		expect(await sizeOf(user[1]!.image_url!)).toEqual({ width: 16, height: MAX_MODEL_IMAGE_SIDE });
		expect(user[1]!.detail).toBe("high");
		expect(user[2]!.image_url).toBe(small);
		// Text that happens to quote a picture is text.
		expect(user[0]!.text).toBe(tall);
		expect(await sizeOf((fitted.input[2] as unknown as { output: Array<{ image_url: string }> }).output[0]!.image_url)).toEqual({ width: 16, height: MAX_MODEL_IMAGE_SIDE });
		expect({ ...fitted, input: undefined }).toEqual({ ...body, input: undefined } as never);
		// The caller's request, which is stored with the run, stays as it was.
		expect(body).toEqual(before);
	});

	test("returns a request without a picture to fit unchanged, whatever its shape", async () => {
		for (const body of [undefined, null, "text", { model: "m", input: "one question" }, { input: [{ role: "user", content: "hi" }] }, { input: [null, 3] }]) {
			expect(await fitRequestImages(body)).toBe(body as never);
		}
	});
});

describe("the shared client", () => {
	const environment = { key: process.env.OPENAI_API_KEY, url: process.env.OPENAI_API_BASE_URL };
	afterEach(() => {
		for (const [name, value] of [["OPENAI_API_KEY", environment.key], ["OPENAI_API_BASE_URL", environment.url]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	test("sends no picture past the limits, whoever built the request", async () => {
		const received: Array<{ input: Array<{ content: Array<{ image_url: string }> }> }> = [];
		using server = Bun.serve({
			port: 0,
			fetch: async (request) => {
				received.push(await request.json() as never);
				return Response.json({ id: "resp_1", object: "response", status: "completed", output: [] });
			},
		});
		process.env.OPENAI_API_KEY = "test-key";
		process.env.OPENAI_API_BASE_URL = `http://localhost:${server.port}/v1`;
		await getOpenAIClient().responses.create({
			model: "m",
			input: [{ role: "user", content: [{ type: "input_image", detail: "high", image_url: dataUrl(await screenshot(16, MAX_MODEL_IMAGE_SIDE + 10)) }] }],
		});
		expect(received).toHaveLength(1);
		expect(await sizeOf(received[0]!.input[0]!.content[0]!.image_url)).toEqual({ width: 16, height: MAX_MODEL_IMAGE_SIDE });
	});
});
