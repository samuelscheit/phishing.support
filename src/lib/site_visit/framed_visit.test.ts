import { afterEach, describe, expect, test } from "bun:test";
import sharp from "sharp";

import { createExfiltrationCanaries } from "../exfiltration/canaries";
import { visitSite } from "../website/archive/visit_site";
import { isBlankCapture } from "../website/visit/page_preview";
import { chromiumAvailable, html, launchTestChromium, refIn, ScriptedModel } from "../browser/task/test_helpers";
import { taskAgentVisit } from "./agent";
import { visitPages } from "./evidence";

const fast = { renderSettleMs: 800, visitPollMs: 150, visitStepQuietMs: 400 } as const;

const servers: Array<{ stop(force?: boolean): unknown }> = [];
afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
});

/**
 * A wrapper site as production case 385161350663380482 was: the submitted
 * page is only a full-screen iframe of another site (a Google Apps Script
 * app), whose script adds the app's own frame late. The app opens a login
 * dialog in place and submits it with fetch; a failed login shows an error,
 * and the address never changes.
 */
function serveFramedLogin() {
	const posts: string[] = [];
	const app = Bun.serve({
		port: 0,
		fetch: async (request) => {
			const { pathname } = new URL(request.url);
			if (pathname === "/callback" && request.method === "POST") {
				posts.push(await request.text());
				await Bun.sleep(300);
				return Response.json({ ok: false });
			}
			if (pathname === "/inner") {
				return html(`<div style="font:16px sans-serif;padding:24px;background:#0b3d91;color:#fff;min-height:90vh">
<h1>Dashboard PBM</h1><p>Sistem informasi posko.</p><button id="open">Login Admin</button>
<div id="dialog" style="display:none;margin-top:16px;background:#fff;color:#000;padding:16px">
<label>Username <input id="user" aria-label="Username"></label>
<label>Password <input id="pass" type="password" aria-label="Password"></label>
<button id="login">Login</button><p id="error" style="color:#c00"></p></div>
<script>
document.getElementById("open").onclick = () => { document.getElementById("dialog").style.display = "block"; };
document.getElementById("login").onclick = async () => {
	const answer = await fetch("/callback", { method: "POST", body: JSON.stringify({ user: document.getElementById("user").value, pass: document.getElementById("pass").value }) });
	if (!(await answer.json()).ok) document.getElementById("error").textContent = "Gagal Login: Username atau password salah.";
};
</script></div>`, "App");
			}
			// The app's shell: a full-screen frame whose script loads the app itself a moment later. Until then it
			// paints only a sliver of its frame, as the Apps Script shell did: not one flat colour, yet nothing to see.
			return html(`<style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%}</style><div style="position:fixed;left:0;top:0;width:3px;height:70px;background:#0b1e3a"></div>
<script>setTimeout(() => { const frame = document.createElement("iframe"); frame.src = "/inner"; document.body.appendChild(frame); }, 1500);</script>`, "Shell");
		},
	});
	servers.push(app);
	const wrapper = Bun.serve({
		port: 0,
		// A different site than the app's (localhost against 127.0.0.1): the app runs in a frame of its own process.
		fetch: () => html(`<style>html,body{margin:0;height:100%;overflow:hidden}iframe{position:fixed;inset:0;border:0;width:100%;height:100%}</style><iframe src="http://localhost:${app.port}/app"></iframe>`, "DASHBOARD PBM"),
	});
	servers.push(wrapper);
	return { posts, url: `http://127.0.0.1:${wrapper.port}/` };
}

describe.skipIf(!chromiumAvailable)("a visit of a site that lives in late, cross-site frames", () => {
	test("pictures the page once its frames painted, and records the dialog, the filled form before its submit and the error after it as steps", async () => {
		const { posts, url } = serveFramedLogin();
		const canaries = createExfiltrationCanaries();
		const model = new ScriptedModel([
			(page) => ({ calls: [{ name: "click", arguments: { ref: refIn(page, 'button "Login Admin"') } }] }),
			(page) => ({
				calls: [
					{ name: "type", arguments: { ref: refIn(page, 'textbox "Username"'), text: canaries.email } },
					{ name: "type", arguments: { ref: refIn(page, 'textbox "Password"'), text: "{{secret:password}}" } },
				],
			}),
			(page) => ({ calls: [{ name: "click", arguments: { ref: refIn(page, 'button "Login"') } }] }),
			(page) => {
				expect(page).toContain("Gagal Login");
				return { calls: [{ name: "done", arguments: { result: { asksForPhone: false, blockedByChallenge: false, stoppedReason: "The login was rejected." }, summary: "Done." } }] };
			},
		]);

		const { initial, recording } = await visitSite(
			{ url, walk: () => ({ canaries, agent: taskAgentVisit(() => model) }) },
			{ ...fast, getBrowser: () => launchTestChromium({}, ["--site-per-process"]) },
		);

		// The first picture shows the app, not the white page before its frames painted.
		expect(initial.screenshotPng).toBeDefined();
		expect(await isBlankCapture(initial.screenshotPng!)).toBe(false);
		expect((await sharp(initial.screenshotPng!).stats()).channels[2]!.mean).toBeLessThan(200);

		expect(recording?.agent.outcome).toBe("completed");
		expect(posts).toHaveLength(1);
		const pages = visitPages(initial, recording!, canaries);
		// The open dialog, the filled form, and the error: the address never changed.
		expect(pages.length).toBeGreaterThanOrEqual(4);
		expect(new Set(pages.map((page) => page.archive.url))).toEqual(new Set([url]));
		for (const page of pages) {
			expect(page.archive.screenshotPng).toBeDefined();
			expect(await isBlankCapture(page.archive.screenshotPng!)).toBe(false);
			// Every picture shows the desktop screen the visit presents, as wide as its first.
			expect(await sharp(page.archive.screenshotPng!).metadata()).toMatchObject({ width: 1920 });
		}
		// The submit sent the password while the filled form was shown: that page is the one that sent it.
		const submitted = pages.findIndex((page) => page.dataSent.some((sent) => sent.fields.includes("password")));
		expect(submitted).toBeGreaterThan(0);
		expect(pages[submitted]!.dataSent).toEqual([expect.objectContaining({ method: "POST", fields: expect.arrayContaining(["password"]), sameSite: false })]);
		// A page after it shows the answer.
		expect(pages.length).toBeGreaterThan(submitted + 1);
		// Each step is a page of its own, pictured differently from the one before.
		const shots = pages.map((page) => page.archive.screenshotPng!.toString("base64"));
		expect(new Set(shots).size).toBe(shots.length);
	}, 60_000);
});
