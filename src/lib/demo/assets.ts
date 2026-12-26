import { join } from "node:path";
import tailwind from "@tailwindcss/postcss";
import postcss from "postcss";

async function buildAssets() {
	const source = join(import.meta.dir, "../..");
	const from = join(source, "app/globals.css");
	const [client, stylesheet] = await Promise.all([
		Bun.build({
			entrypoints: [join(import.meta.dir, "client.tsx")],
			target: "browser",
			minify: true,
			define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": "{}" },
		}),
		postcss([tailwind({ base: source })]).process(await Bun.file(from).text(), { from }),
	]);
	if (client.outputs.length !== 1) throw new Error("Expected one self-contained browser bundle for the local demo.");
	return {
		"/demo.js": client.outputs[0]!,
		"/demo.css": new Blob([stylesheet.css], { type: "text/css" }),
	};
}

let assets: ReturnType<typeof buildAssets> | undefined;
export function demoAssets() {
	return assets ??= buildAssets();
}
