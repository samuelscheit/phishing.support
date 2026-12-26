import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the launch command serves its own case and browser assets on loopback, leaving no database or blobs after shutdown", async () => {
	const directory = mkdtempSync(join(tmpdir(), "demo-test-"));
	const temporary = mkdtempSync(join(directory, "tmp-"));
	const unrelated = join(directory, "unrelated.sqlite");
	writeFileSync(unrelated, "outside the demo");
	const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "scripts/demo.ts"], {
		env: {
			TMPDIR: temporary, HOME: directory, DB_FILE_NAME: unrelated, HOSTNAME: "0.0.0.0", PORT: "1",
			OPERATOR_PASSWORD: "unrelated-environment", NEXT_PUBLIC_SITE_URL: "https://unrelated.test",
		},
		stdout: "pipe", stderr: "pipe", stdin: "ignore",
	});
	const stop = setTimeout(() => child.kill("SIGKILL"), 45_000);
	try {
		const reader = child.stdout.getReader();
		const decoder = new TextDecoder();
		let output = "";
		while (!output.includes("\n")) {
			const { value, done } = await reader.read();
			if (done) break;
			output += decoder.decode(value, { stream: true });
		}
		reader.releaseLock();
		const origin = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
		if (!origin) throw new Error(`The demo failed to start. ${await new Response(child.stderr).text()}`);
		const get = (path: string) => fetch(origin + path, { redirect: "error", signal: AbortSignal.timeout(10_000) });
		const index = await (await get("/")).text();
		expect(index).toContain("Local demo");
		expect(index).not.toContain("unrelated");
		const page = index.match(/href="(\/submissions\/\d+)"/)?.[1];
		expect(page).toBeDefined();
		expect(await (await get(page!)).text()).toContain("Sample delivery notice");
		const replay = await fetch(origin + "/demo/replay", { method: "POST", headers: { origin }, redirect: "error" });
		expect(replay.ok).toBe(true);
		expect(await (await get(page!)).text()).toContain("Recovered.");
		for (const resource of ["/demo.js", "/demo.css"]) {
			const asset = await get(resource);
			expect(asset.status).toBe(200);
			expect(asset.headers.get("content-type")).toContain(resource.endsWith(".js") ? "javascript" : "text/css");
			const content = await asset.text();
			expect(content).not.toContain("unrelated-environment");
			expect(content).not.toContain("https://unrelated.test");
			if (resource.endsWith(".js")) {
				expect(content).toContain("Replay email");
				expect(new Bun.Transpiler({ loader: "js" }).scan(content).imports).toEqual([]);
				expect(content).not.toContain("OPERATOR_PASSWORD");
			} else {
				expect(content).toContain(".text-amber-950");
				expect(content).not.toMatch(/@import|url\(["']?https?:/);
			}
		}
		child.kill("SIGTERM");
		expect(await child.exited).toBe(0);
		expect(readFileSync(unrelated, "utf8")).toBe("outside the demo");
		expect(readdirSync(temporary)).toEqual([]);
	} finally {
		clearTimeout(stop);
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		rmSync(directory, { recursive: true, force: true });
	}
}, 50_000);

test("failed migration startup leaves neither a listener nor a partial demo database", async () => {
	const directory = mkdtempSync(join(tmpdir(), "demo-startup-test-"));
	const temporary = mkdtempSync(join(directory, "tmp-"));
	try {
		const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", join(import.meta.dir, "../../../scripts/demo.ts")], {
			cwd: directory,
			env: { HOME: directory, TMPDIR: temporary },
			stdout: "pipe", stderr: "pipe", stdin: "ignore",
		});
		const stop = setTimeout(() => child.kill("SIGKILL"), 10_000);
		try {
			const [code, output, error] = await Promise.all([
				child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
			]);
			expect(code).not.toBe(0);
			expect(output).not.toContain("http://127.0.0.1:");
			expect(error).toContain("Run the demo from the project root");
			expect(readdirSync(temporary)).toEqual([]);
		} finally {
			clearTimeout(stop);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 15_000);
