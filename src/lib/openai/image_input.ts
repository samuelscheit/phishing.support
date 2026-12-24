import sharp from "sharp";

import { errorText } from "../util/error_text";
import { isRecord } from "../util/values";

/**
 * What every model behind the gateway accepts of a picture: Claude, the
 * fallback, refuses a whole request over one image longer than 8000 px on a
 * side or larger than 10 MB as base64 (HTTP 400), which ended an escalation
 * for good (issue #90). A full-page capture easily exceeds both.
 */
export const MAX_MODEL_IMAGE_SIDE = 8_000;
export const MAX_MODEL_IMAGE_BASE64 = 10_000_000;

const BASE64_IMAGE = /^data:image\/[\w.+-]+;base64,/i;

/**
 * A picture's data address within those limits, unchanged when it already is.
 * A page too long is cut to its top rather than scaled: what a visitor sees
 * first stays readable, and the page's whole text goes along in words. One
 * whose bytes are still too many is encoded again as WebP. Anything that
 * holds no readable picture is left to the model to judge.
 */
export async function fitModelImage(url: string): Promise<string> {
	const prefix = url.match(BASE64_IMAGE)?.[0];
	if (!prefix || url.length === prefix.length) return url;
	try {
		const image = sharp(Buffer.from(url.slice(prefix.length), "base64"), { limitInputPixels: false });
		const { width, height } = await image.metadata();
		const tooLong = width > MAX_MODEL_IMAGE_SIDE || height > MAX_MODEL_IMAGE_SIDE;
		if (!tooLong && url.length - prefix.length <= MAX_MODEL_IMAGE_BASE64) return url;
		const shown = tooLong
			? image.extract({ left: 0, top: 0, width: Math.min(width, MAX_MODEL_IMAGE_SIDE), height: Math.min(height, MAX_MODEL_IMAGE_SIDE) })
			: image;
		const png = tooLong ? (await shown.clone().png().toBuffer()).toString("base64") : undefined;
		if (png !== undefined && png.length <= MAX_MODEL_IMAGE_BASE64) return `data:image/png;base64,${png}`;
		return `data:image/webp;base64,${(await shown.webp({ quality: 80 }).toBuffer()).toString("base64")}`;
	} catch (error) {
		console.warn(`A picture for the model could not be read and is sent as it is: ${errorText(error)}`);
		return url;
	}
}

/** `value` with every `input_image` in it fitted (`fitModelImage`); the same object when nothing changed. */
async function fitImagesIn(value: unknown): Promise<unknown> {
	if (Array.isArray(value)) {
		const fitted = await Promise.all(value.map(fitImagesIn));
		return fitted.some((entry, index) => entry !== value[index]) ? fitted : value;
	}
	if (!isRecord(value)) return value;
	if (value.type === "input_image") {
		if (typeof value.image_url !== "string") return value;
		const url = await fitModelImage(value.image_url);
		return url === value.image_url ? value : { ...value, image_url: url };
	}
	// A message holds its pictures in `content`, a tool's answer in `output`.
	for (const key of ["content", "output"] as const) {
		if (!Array.isArray(value[key])) continue;
		const fitted = await fitImagesIn(value[key]);
		if (fitted !== value[key]) return { ...value, [key]: fitted };
	}
	return value;
}

/** A Responses request with every picture in its input fitted; the request passed in is never changed. */
export async function fitRequestImages(body: unknown): Promise<unknown> {
	if (!isRecord(body) || !Array.isArray(body.input)) return body;
	const input = await fitImagesIn(body.input);
	return input === body.input ? body : { ...body, input };
}
