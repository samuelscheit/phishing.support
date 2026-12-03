import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import puppeteer from "rebrowser-puppeteer-core";

import { useTemporaryDatabase } from "../../../db/test_helpers";
import { validateAbuseReportRequest } from "../../contracts";
import { AbuseRepository } from "../../repository";
import { contactRoute } from "../../resolver/routes";
import { providerDefinitionHasValidHash } from "../kit/pin";
import { getProviderSubmissionProviderForMailbox } from "../submission_registry_default";
import { executeProviderSubmission } from "../submission_execution";
import type { ProviderSubmissionProvider } from "../submission_contracts";
import { GOOGLE_CLOUD_PROVIDER } from "./definition";
import {
	buildGoogleCloudSubmissionPayload,
	googleCloudAbuseDate,
	googleCloudServiceForTarget,
	storedGoogleCloudSubmissionPayload,
} from "./payload";
import {
	googleCloudDraft,
	prepareGoogleCloudExternalSubmission,
	readGoogleCloudSubmitResponse,
	submitGoogleCloudSubmission,
	type GoogleCloudSubmissionDependencies,
} from "./submission";
import { defineProvider } from "../kit/provider";
import { GOOGLE_CLOUD_BROWSER_NEVER_STARTED, requeueGoogleCloudRunsWhoseBrowserNeverStarted } from "./requeue_never_sent";

useTemporaryDatabase();

const capturedAt = new Date("2026-10-31T09:41:07.123Z");
const description = "The captured page impersonates Google and asks for an email or phone number to sign in, collecting login credentials.";

function payload(observedUrls = ["https://sites.google.com/view/revert-change"], target = "sites.google.com") {
	const value = buildGoogleCloudSubmissionPayload({ target, observedUrls, description, capturedAt, caseUrl: "https://phishing.support/submissions/374851334366564352" });
	if (!value) throw new Error("Expected a Google Cloud payload.");
	return value;
}

describe("Google Cloud abuse report payload", () => {
	test("owns Google's IP abuse mailboxes (including RIPE/LACNIC IPv6 contacts), which route to the form and deduplicate", () => {
		expect(providerDefinitionHasValidHash(GOOGLE_CLOUD_PROVIDER)).toBeTrue();
		expect(GOOGLE_CLOUD_PROVIDER.exactMailboxes).toEqual([
			"network-abuse@google.com",
			"google-cloud-compliance@google.com",
			"ripe-contact@google.com",
			"lacnic-contact@google.com",
		]);
		const routeKeys = new Set<string>();
		for (const mailbox of GOOGLE_CLOUD_PROVIDER.exactMailboxes) {
			expect(getProviderSubmissionProviderForMailbox(mailbox)?.definition.key).toBe("google_cloud");
			const route = contactRoute({ email: mailbox, providerName: "Google LLC", provenance: {}, snapshot: {} });
			expect(route).toMatchObject({
				routeType: "provider_submission",
				providerRegistryKey: "google_cloud",
				verifiedEmail: mailbox,
			});
			routeKeys.add(route.routeKey);
		}
		// Dual-stack Google hosts (e.g. ARIN IPv4 network-abuse@ + RIPE IPv6 ripe-contact@) merge into one route.
		expect([...routeKeys]).toEqual(["provider_submission:google_cloud:contact"]);
		// Unrelated mailboxes on google.com are not matched by domain inference.
		expect(contactRoute({ email: "other-contact@google.com", providerName: "Google LLC", provenance: {}, snapshot: {} }).routeType).toBe("email");
	});

	test("infers the Cloud product from the host, and leaves other Google hosts to Google's triage", () => {
		expect(googleCloudServiceForTarget("storage.googleapis.com")).toBe("cloud_storage");
		expect(googleCloudServiceForTarget("firebasestorage.googleapis.com")).toBe("cloud_storage");
		expect(googleCloudServiceForTarget("evil-project.appspot.com")).toBe("google_app_engine");
		expect(googleCloudServiceForTarget("20260101t000000-dot-evil.uc.r.appspot.com")).toBe("google_app_engine");
		expect(googleCloudServiceForTarget("34.102.117.75")).toBe("compute_engine");
		expect(googleCloudServiceForTarget("sites.google.com")).toBe("n_a");
		expect(googleCloudServiceForTarget("script.google.com")).toBe("n_a");
		// A lookalike that only ends in the same characters is not App Engine.
		expect(googleCloudServiceForTarget("notappspot.com")).toBe("n_a");
	});

	test("names the abusive URLs first, with the UTC time Google asks for, inside the 1,000-character field", () => {
		const durable = payload();
		expect(storedGoogleCloudSubmissionPayload(durable)).toEqual(durable);
		expect(durable.report).toMatchObject({ service: "n_a", abuseDate: "10/31/2026" });
		const details = durable.report.abuseDetails;
		expect(details.length).toBeLessThanOrEqual(1_000);
		expect(details).toContain("Abusive URLs:\n- https://sites.google.com/view/revert-change");
		expect(details).toContain("Observed: 2026-10-31T09:41:07Z (UTC).");
		expect(details).toContain("Evidence (screenshot, archived page, analysis): https://phishing.support/submissions/374851334366564352");
		expect(details).toContain("Google Cloud Acceptable Use Policy");
		expect(googleCloudAbuseDate(new Date("2026-01-05T23:59:59Z"))).toBe("01/05/2026");
	});

	test("keeps every URL when there are too many for the narrative, and never exceeds the field", () => {
		const urls = Array.from({ length: 30 }, (_, index) => `https://storage.googleapis.com/kit-bucket/login-${index}-${"x".repeat(20)}.html`);
		const durable = payload(urls, "storage.googleapis.com");
		expect(durable.report.service).toBe("cloud_storage");
		expect(durable.report.abuseDetails.length).toBeLessThanOrEqual(1_000);
		expect(durable.report.abuseDetails).toStartWith("Abusive URLs:\n- https://storage.googleapis.com/kit-bucket/login-0-");
	});

	test("drops URLs on other hosts and rejects a tampered draft", () => {
		expect(buildGoogleCloudSubmissionPayload({ target: "sites.google.com", observedUrls: ["https://evil.example/"], description, capturedAt })).toBeUndefined();
		const durable = payload();
		expect(storedGoogleCloudSubmissionPayload({ ...durable, report: { ...durable.report, service: "compute_engine" } })).toBeUndefined();
		expect(storedGoogleCloudSubmissionPayload({ ...durable, report: { ...durable.report, abuseDetails: "x".repeat(1_001) } })).toBeUndefined();
		expect(storedGoogleCloudSubmissionPayload({ ...durable, target: { ...durable.target, observedUrls: ["https://evil.example/"] } })).toBeUndefined();
	});

	test("only Google's explicit answer decides: a 4xx rejects, anything unreadable stays ambiguous", async () => {
		const response = (status: number, text: string) => ({ status: () => status, text: async () => text });
		await expect(readGoogleCloudSubmitResponse(response(200, ACCEPTED.body))).resolves.toEqual({ outcome: "accepted", caseId: "9-1234567890123" });
		await expect(readGoogleCloudSubmitResponse(response(200, `{"result":["SUCCESS"]}`))).resolves.toEqual({ outcome: "accepted" });
		await expect(readGoogleCloudSubmitResponse(response(200, CAPTCHA_REQUIRED.body))).resolves.toEqual({ outcome: "captcha_required" });
		await expect(readGoogleCloudSubmitResponse(response(200, `{"result":["PERM_FAILURE"]}`))).rejects.toMatchObject({ name: "ProviderSubmissionRejectedError" });
		// A validation error on a field, or an empty answer, created no case Google confirmed: ambiguous, not success.
		await expect(readGoogleCloudSubmitResponse(response(200, `{"result":["REQUIRED_FORM_FRD_VALUE:8000020:"]}`))).rejects.toThrow("unrecognized answer");
		await expect(readGoogleCloudSubmitResponse(response(200, "{}"))).rejects.toThrow("unrecognized answer");
		await expect(readGoogleCloudSubmitResponse(response(400, "bad request"))).rejects.toMatchObject({ name: "ProviderSubmissionRejectedError" });
		await expect(readGoogleCloudSubmitResponse(response(503, "unavailable"))).rejects.not.toMatchObject({ name: "ProviderSubmissionRejectedError" });
		await expect(readGoogleCloudSubmitResponse(response(200, "<html>"))).rejects.toThrow("unreadable response");
	});

	test("the irreversible click refuses to run without the form its preflight prepared", async () => {
		const context = { routeId: 1n, runId: 1n, payload: payload() as unknown as Record<string, unknown> };
		for (const state of [undefined, {}, { session: {} }, { timeouts: {} }]) {
			await expect(submitGoogleCloudSubmission(context, { state })).rejects.toThrow("Google Cloud submission requires its prepared form page.");
		}
	});
});

const chromiumExecutable = process.env.PHISHING_TEST_CHROMIUM
	?? `${homedir()}/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell`;
const chromiumAvailable = await Bun.file(chromiumExecutable).exists();

type FormAnswer = { status: number; body: string } | "never";
const ACCEPTED = { status: 200, body: `)]}'\n{"header":[],"result":["SUCCESS"],"case_id":"9-1234567890123","submit_error":[]}` };
const CAPTCHA_REQUIRED = { status: 200, body: `{"header":[],"result":["REQUIRED_RECAPTCHA:"],"submit_error":[]}` };

/**
 * Google's form as observed on 2026-10-31: the same field IDs, button,
 * endpoint and confirmation; an invisible reCAPTCHA token on each request;
 * and on `REQUIRED_RECAPTCHA` a checkbox widget whose token the next request
 * carries as `recaptcha_response`. Answers are served in order. `solver`
 * plays Browser Fabric's solver on that widget: it publishes its state on
 * the top document and, once solved, leaves its token in the widget.
 */
function googleCloudForm(answers: FormAnswer | FormAnswer[], captchaDelayMs = 300, solver: { token: string; afterFallback?: true } | { failure: string } | { stuck: true } = { token: "solved-checkbox-token" }) {
	const queue = Array.isArray(answers) ? [...answers] : [answers];
	const posts: Array<Record<string, string>> = [];
	const server = Bun.serve({
		port: 0,
		fetch: async (request) => {
			const url = new URL(request.url);
			if (request.method === "POST" && url.pathname === "/apis/cufinsert") {
				const body = await request.json() as { resource: { header: Array<{ name: string; value: string }> }; recaptcha_response_v3?: string; recaptcha_response?: string };
				posts.push({ ...Object.fromEntries(body.resource.header.map(({ name, value }) => [name, value])), recaptcha: body.recaptcha_response_v3 ?? "", recaptchaCheckbox: body.recaptcha_response ?? "" });
				const answer = queue.length > 1 ? queue.shift()! : queue[0]!;
				if (answer === "never") return new Promise<Response>(() => undefined);
				return new Response(answer.body, { status: answer.status, headers: { "content-type": "application/json" } });
			}
			return new Response(`<!DOCTYPE html><html><body><form class="cf">
<input id="email_prefill_req" name="email_prefill_req" type="text">
${["n_a", "google_app_engine", "compute_engine", "cloud_storage"].map((value) => `<label><input type="radio" name="Google_Cloud_Platform_Service" id="Google_Cloud_Platform_Service--${value}" value="${value}">${value}</label>`).join("")}
<input id="abuse_date" name="abuse_date" placeholder="MM/DD/YYYY" type="text">
<textarea id="abuse_details" name="abuse_details" maxlength="1000"></textarea>
<div class="g-recaptcha-v2"></div>
<div class="notification-area"></div>
<button class="submit-button" type="button">Submit</button>
<div class="confirmation-message__text" style="display:none">Thanks for your request. We'll only follow up with you if we need additional information.</div>
</form><script>
let checkbox = false;
// The live form loads reCAPTCHA asynchronously and adds its token to the request.
setTimeout(() => { window.grecaptcha = { execute: async () => "recaptcha-token", getResponse: () => "" }; }, ${captchaDelayMs});
document.querySelector(".submit-button").addEventListener("click", async () => {
	const field = (name) => document.querySelector("[name='" + name + "']" + (name === "Google_Cloud_Platform_Service" ? ":checked" : ""))?.value ?? "";
	const header = ["email_prefill_req", "Google_Cloud_Platform_Service", "abuse_date", "abuse_details"].map((name) => ({ name, value: field(name) }));
	const body = { resource: { form_id: "cloud_platform_report", header } };
	if (checkbox) body.recaptcha_response = window.grecaptcha.getResponse();
	else if (window.grecaptcha) body.recaptcha_response_v3 = await window.grecaptcha.execute();
	const response = await fetch("/apis/cufinsert?v=0", { method: "POST", body: JSON.stringify(body) });
	const answer = response.ok ? JSON.parse((await response.text()).replace(/^\\)\\]\\}'\\n/, "")) : undefined;
	if (answer && ["SUCCESS", "ACCEPTED"].includes(answer.result?.[0])) document.querySelector(".confirmation-message__text").style.display = "block";
	else if (answer && answer.result?.[0]?.startsWith("REQUIRED_RECAPTCHA")) {
		checkbox = true;
		const frame = document.createElement("iframe");
		frame.src = "about:blank";
		const response = Object.assign(document.createElement("textarea"), { name: "g-recaptcha-response" });
		document.querySelector(".g-recaptcha-v2").append(frame, response);
		document.querySelector(".notification-area").textContent = "Complete the reCAPTCHA to continue";
		const solver = ${JSON.stringify(solver)};
		const root = document.documentElement;
		// The solver's writes come after the wait's first look, as on the live form, where it takes seconds at least.
		setTimeout(() => root.setAttribute("data-captcha-state", "solving"), 400);
		setTimeout(() => {
			if (solver.stuck) return;
			if (solver.failure) {
				root.setAttribute("data-captcha-detail", solver.failure);
				root.setAttribute("data-captcha-state", "failed");
				return;
			}
			const pass = () => {
				response.value = solver.token;
				window.grecaptcha.getResponse = () => solver.token;
				root.setAttribute("data-captcha-detail", solver.afterFallback ? "recaptcha: token" : "recaptcha-checkbox");
				root.setAttribute("data-captcha-state", "solved");
			};
			if (!solver.afterFallback) return pass();
			// As Fabric's guardian does once the image rounds are over: still solving while it buys a token, then solved with it.
			root.setAttribute("data-captcha-detail", "recaptcha: token fallback");
			root.setAttribute("data-captcha-state", "solving");
			setTimeout(pass, 1_500);
		}, 1_200);
	} else document.querySelector(".notification-area").textContent = "There were problems sending your form.";
});
</script></body></html>`, { headers: { "content-type": "text/html" } });
		},
	});
	return { server, posts, url: `http://127.0.0.1:${server.port}/code/contact/cloud_platform_report` };
}

async function googleCloudRoute() {
	const request = await validateAbuseReportRequest({
		targets: ["sites.google.com"],
		allegationCategory: "phishing",
		description,
		observedUrls: [{ target: "sites.google.com", urls: ["https://sites.google.com/view/revert-change"] }],
	});
	const created = await AbuseRepository.createReport({ request, reporter: { reporterIp: "8.8.8.8" } });
	const [target] = await AbuseRepository.listTargets(created.reportId);
	const route = await AbuseRepository.upsertResolvedRoute(target!.id, contactRoute({ email: "network-abuse@google.com", providerName: "Google LLC", provenance: {}, snapshot: {} }));
	return { created, route };
}

/** A local headless Chrome; `browsers` records each launch and whether it was closed. */
function launcher(browsers: Array<{ closed: boolean }> = [], onClose?: () => void): NonNullable<GoogleCloudSubmissionDependencies["openPage"]> {
	return async () => {
		const browser = await puppeteer.launch({ executablePath: chromiumExecutable, headless: true, args: ["--no-first-run"] });
		const record = { closed: false };
		browsers.push(record);
		browser.on("disconnected", () => { record.closed = true; onClose?.(); });
		return { page: await browser.newPage(), close: () => browser.close() };
	};
}

function browserProvider(
	form: { url: string },
	timeouts?: GoogleCloudSubmissionDependencies["timeouts"],
	openPage: GoogleCloudSubmissionDependencies["openPage"] = launcher(),
): ProviderSubmissionProvider {
	return defineProvider({
		definition: GOOGLE_CLOUD_PROVIDER,
		draft: googleCloudDraft,
		external: {
			prepare: (context, verified) => prepareGoogleCloudExternalSubmission(context, verified, { reportPageUrl: form.url, openPage, ...(timeouts ? { timeouts } : {}) }),
			submit: submitGoogleCloudSubmission,
		},
	});
}

/** The route's one run, still before its marker: the worker retries it as is. */
async function expectRetryable(reportId: bigint, routeId: bigint) {
	const [run] = await AbuseRepository.listProviderRunsForReport(reportId);
	expect(run?.executionStatus).toBe("starting");
	expect((await AbuseRepository.getRoute(routeId))?.status).toBe("running");
}

describe.skipIf(!chromiumAvailable)("Google Cloud abuse form, in a real browser", () => {
	test("fills the form from the durable draft and records Google's confirmation", async () => {
		const form = googleCloudForm(ACCEPTED);
		try {
			const { created, route } = await googleCloudRoute();
			await expect(executeProviderSubmission({ routeId: route.id, provider: browserProvider(form) })).resolves.toEqual({ outcome: "submitted", runId: expect.any(BigInt) });

			expect(form.posts).toHaveLength(1);
			const [sent] = form.posts;
			// The click waited for reCAPTCHA, so the request carries its token.
			expect(sent).toMatchObject({ email_prefill_req: "support@phishing.support", Google_Cloud_Platform_Service: "n_a", recaptcha: "recaptcha-token" });
			expect(sent!.abuse_date).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
			expect(sent!.abuse_details).toContain("- https://sites.google.com/view/revert-change");
			const [run] = await AbuseRepository.listProviderRunsForReport(created.reportId);
			expect(run).toMatchObject({
				executionStatus: "completed",
				confirmationId: "9-1234567890123",
				confirmationText: expect.stringContaining("Thanks for your request"),
				submittedTargets: ["sites.google.com"],
			});
			expect((await AbuseRepository.getRoute(route.id))?.status).toBe("submitted");
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("a form whose reCAPTCHA never loads is never submitted: a plain retry with the browser closed, never 'maybe filed'", async () => {
		const form = googleCloudForm(ACCEPTED, 60_000);
		try {
			const { created, route } = await googleCloudRoute();
			const browsers: Array<{ closed: boolean }> = [];
			const provider = browserProvider(form, { formReadyMs: 1_500 }, launcher(browsers));
			const failure = await executeProviderSubmission({ routeId: route.id, provider }).then(() => undefined, (error: unknown) => error);
			expect(failure).toBeInstanceOf(Error);
			expect(failure).not.toMatchObject({ name: "ProviderSubmissionUnknownExternalStateError" });
			expect((failure as Error).message).toContain("Waiting failed");
			expect(form.posts).toHaveLength(0);
			expect(browsers).toEqual([{ closed: true }]);
			await expectRetryable(created.reportId, route.id);
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("a browser that fails to start (as on 2026-11-22) is a plain retry, and the retry files the report once", async () => {
		const form = googleCloudForm(ACCEPTED);
		try {
			const { created, route } = await googleCloudRoute();
			const crashed = browserProvider(form, undefined, async () => { throw new Error("Protocol error (Target.getBrowserContexts): Target closed"); });
			await expect(executeProviderSubmission({ routeId: route.id, provider: crashed })).rejects.toThrow("Target.getBrowserContexts): Target closed");
			await expectRetryable(created.reportId, route.id);

			// The worker's retry resumes the same run, before its marker.
			await expect(executeProviderSubmission({ routeId: route.id, provider: browserProvider(form) })).resolves.toMatchObject({ outcome: "submitted" });
			expect(form.posts).toHaveLength(1);
			const runs = await AbuseRepository.listProviderRunsForReport(created.reportId);
			expect(runs.map((run) => run.executionStatus)).toEqual(["completed"]);
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("a failure while filling the form closes the browser and sends nothing", async () => {
		const form = googleCloudForm(ACCEPTED);
		try {
			const { created, route } = await googleCloudRoute();
			const browsers: Array<{ closed: boolean }> = [];
			const open = launcher(browsers);
			// The page loses the service radio the payload picks: filling fails after the form was ready.
			const broken = browserProvider(form, undefined, async () => {
				const session = await open();
				await session.page.evaluateOnNewDocument(() => {
					document.addEventListener("DOMContentLoaded", () => document.querySelectorAll("input[type=radio]").forEach((radio) => radio.remove()));
				});
				return session;
			});
			await expect(executeProviderSubmission({ routeId: route.id, provider: broken })).rejects.toThrow("Google_Cloud_Platform_Service--n_a");
			expect(form.posts).toHaveLength(0);
			expect(browsers).toEqual([{ closed: true }]);
			await expectRetryable(created.reportId, route.id);
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("an abort during the preflight closes the browser, sends nothing and leaves the run retryable", async () => {
		const form = googleCloudForm(ACCEPTED, 60_000);
		try {
			const { created, route } = await googleCloudRoute();
			const browsers: Array<{ closed: boolean }> = [];
			const controller = new AbortController();
			const provider = browserProvider(form, undefined, launcher(browsers));
			setTimeout(() => controller.abort(), 1_500);
			await expect(executeProviderSubmission({ routeId: route.id, provider, signal: controller.signal })).rejects.toThrow("Google Cloud abuse report submission was canceled.");
			expect(form.posts).toHaveLength(0);
			// The abort closes it at once, not when the form-ready wait would have timed out.
			await Bun.sleep(200);
			expect(browsers).toEqual([{ closed: true }]);
			await expectRetryable(created.reportId, route.id);
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("an abort while the browser is still starting closes it once it arrives", async () => {
		const form = googleCloudForm(ACCEPTED);
		try {
			const { created, route } = await googleCloudRoute();
			const browsers: Array<{ closed: boolean }> = [];
			const closed = Promise.withResolvers<void>();
			const open = launcher(browsers, closed.resolve);
			const controller = new AbortController();
			const slow = browserProvider(form, undefined, async () => {
				controller.abort();
				return open();
			});
			await expect(executeProviderSubmission({ routeId: route.id, provider: slow, signal: controller.signal })).rejects.toThrow("Google Cloud abuse report submission was canceled.");
			await closed.promise;
			expect(browsers).toEqual([{ closed: true }]);
			expect(form.posts).toHaveLength(0);
			await expectRetryable(created.reportId, route.id);
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("an abort after the click closes the browser and leaves the route for a person: the request may have been sent", async () => {
		const form = googleCloudForm("never");
		try {
			const { created, route } = await googleCloudRoute();
			const browsers: Array<{ closed: boolean }> = [];
			const controller = new AbortController();
			const provider = browserProvider(form, undefined, launcher(browsers));
			const watching = (async () => {
				while (form.posts.length === 0) await Bun.sleep(50);
				controller.abort();
			})();
			await expect(executeProviderSubmission({ routeId: route.id, provider, signal: controller.signal })).rejects.toBeInstanceOf(Error);
			await watching;
			expect(form.posts).toHaveLength(1);
			expect(browsers).toEqual([{ closed: true }]);
			const [run] = await AbuseRepository.listProviderRunsForReport(created.reportId);
			expect(run?.executionStatus).not.toBe("starting");
			expect((await AbuseRepository.getRoute(route.id))?.status).not.toBe("running");
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("when Google asks for the checkbox reCAPTCHA, the browser's solver passes it and the same form is sent once more", async () => {
		const form = googleCloudForm([CAPTCHA_REQUIRED, ACCEPTED]);
		try {
			const { created, route } = await googleCloudRoute();
			await expect(executeProviderSubmission({ routeId: route.id, provider: browserProvider(form) })).resolves.toEqual({ outcome: "submitted", runId: expect.any(BigInt) });

			expect(form.posts).toHaveLength(2);
			expect(form.posts[0]).toMatchObject({ recaptcha: "recaptcha-token", recaptchaCheckbox: "" });
			expect(form.posts[1]).toMatchObject({ recaptchaCheckbox: "solved-checkbox-token" });
			// Both requests carry the same report.
			expect(form.posts[1]!.abuse_details).toBe(form.posts[0]!.abuse_details);
			const [run] = await AbuseRepository.listProviderRunsForReport(created.reportId);
			expect(run).toMatchObject({ executionStatus: "completed", confirmationId: "9-1234567890123" });
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("a solved reCAPTCHA Google still asks again for goes to a person, with no third request: nothing was filed and the report is fine", async () => {
		const form = googleCloudForm(CAPTCHA_REQUIRED);
		try {
			const { route } = await googleCloudRoute();
			await expect(executeProviderSubmission({ routeId: route.id, provider: browserProvider(form) })).resolves.toMatchObject({
				outcome: "needs_human",
				reason: "Google Cloud abuse form asked for the reCAPTCHA again after the solved one; no case was created.",
			});
			expect(form.posts).toHaveLength(2);
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("when the image rounds give no token, Fabric's token fallback is waited for and its token sent", async () => {
		const form = googleCloudForm([CAPTCHA_REQUIRED, ACCEPTED], 300, { token: "bought-token", afterFallback: true });
		try {
			const { route } = await googleCloudRoute();
			await expect(executeProviderSubmission({ routeId: route.id, provider: browserProvider(form) })).resolves.toMatchObject({ outcome: "submitted" });
			expect(form.posts).toHaveLength(2);
			expect(form.posts[1]).toMatchObject({ recaptchaCheckbox: "bought-token" });
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("a checkbox the solver fails on, or does not pass in time, goes to a person: Google created no case and nothing is resent", async () => {
		const cases: Array<[{ failure: string } | { stuck: true }, { checkboxMs: number } | undefined, string]> = [
			[{ failure: "recaptcha: image grid not solved" }, undefined, "Google Cloud's checkbox reCAPTCHA: the captcha solver failed (recaptcha: image grid not solved); Google created no case."],
			[{ stuck: true }, { checkboxMs: 1_000 }, "Google Cloud's checkbox reCAPTCHA: no token within 1 s (solving); Google created no case."],
		];
		for (const [solver, timeouts, reason] of cases) {
			const form = googleCloudForm(CAPTCHA_REQUIRED, 300, solver);
			try {
				const { route } = await googleCloudRoute();
				const provider = browserProvider(form, timeouts);
				await expect(executeProviderSubmission({ routeId: route.id, provider })).resolves.toMatchObject({ outcome: "needs_human", reason });
				expect(form.posts).toHaveLength(1);
				expect((await AbuseRepository.getRoute(route.id))?.status).toBe("needs_human");
			} finally {
				form.server.stop(true);
			}
		}
	}, 60_000);

	test("the one-off repair requeues only the routes whose browser provably never started, and their retry files once", async () => {
		const form = googleCloudForm(ACCEPTED);
		try {
			// The old provider opened its browser after the marker: any failure there was "maybe filed".
			const stuck = async (failure: string) => {
				const created = await googleCloudRoute();
				const job = await AbuseRepository.enqueueJob({ jobType: "submit_provider", reportId: created.created.reportId, routeId: created.route.id, dedupeKey: `provider-submit:${created.route.id.toString()}` });
				expect((await AbuseRepository.claimNextJob("worker", 60_000, { jobTypes: ["submit_provider"] }))?.id).toBe(job.id);
				const oldProvider = defineProvider({ definition: GOOGLE_CLOUD_PROVIDER, draft: googleCloudDraft, submit: async () => { throw new Error(failure); } });
				await expect(executeProviderSubmission({ routeId: created.route.id, provider: oldProvider })).rejects.toMatchObject({ name: "ProviderSubmissionUnknownExternalStateError" });
				await AbuseRepository.markJobUnknownExternalState({ jobId: job.id, owner: "worker", error: failure });
				return { ...created, job };
			};
			const neverStarted = await stuck(GOOGLE_CLOUD_BROWSER_NEVER_STARTED);
			const afterClick = await stuck(`Google Cloud abuse form sent no readable answer: ${GOOGLE_CLOUD_BROWSER_NEVER_STARTED}`);
			const otherLaunch = await stuck("Protocol error (Target.getBrowserContexts): Target closed after navigation");

			expect(await requeueGoogleCloudRunsWhoseBrowserNeverStarted()).toEqual([neverStarted.route.id]);
			expect((await AbuseRepository.getRoute(neverStarted.route.id))?.status).toBe("queued");
			const [run] = await AbuseRepository.listProviderRunsForReport(neverStarted.created.reportId);
			expect(run).toMatchObject({ executionStatus: "starting", failureReason: null });
			for (const other of [afterClick, otherLaunch]) {
				expect((await AbuseRepository.getRoute(other.route.id))?.status).toBe("unknown_external_state");
				const [otherRun] = await AbuseRepository.listProviderRunsForReport(other.created.reportId);
				expect(otherRun?.executionStatus).toBe("unknown_external_state");
			}
			// Running it again changes nothing.
			expect(await requeueGoogleCloudRunsWhoseBrowserNeverStarted()).toEqual([]);

			// The queued job is the one the worker claims, and its run files the report once.
			const claimed = await AbuseRepository.claimNextJob("worker-2", 60_000, { jobTypes: ["submit_provider"] });
			expect(claimed?.id).toBe(neverStarted.job.id);
			await expect(executeProviderSubmission({ routeId: neverStarted.route.id, provider: browserProvider(form) })).resolves.toMatchObject({ outcome: "submitted" });
			expect(form.posts).toHaveLength(1);
			const runs = await AbuseRepository.listProviderRunsForReport(neverStarted.created.reportId);
			expect(runs.map((stored) => [stored.id, stored.executionStatus])).toEqual([[run!.id, "completed"]]);
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("an explicit 4xx from the form is a rejection, never retried", async () => {
		const form = googleCloudForm({ status: 400, body: `{"error":"invalid"}` });
		try {
			const { route } = await googleCloudRoute();
			const browsers: Array<{ closed: boolean }> = [];
			await expect(executeProviderSubmission({ routeId: route.id, provider: browserProvider(form, undefined, launcher(browsers)) })).resolves.toMatchObject({ outcome: "provider_rejected" });
			expect(browsers).toEqual([{ closed: true }]);
			expect(form.posts).toHaveLength(1);
			expect((await AbuseRepository.getRoute(route.id))?.status).toBe("provider_rejected");
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("no answer after the click is ambiguous: the route waits for a person instead of sending twice", async () => {
		const form = googleCloudForm("never");
		try {
			const { created, route } = await googleCloudRoute();
			const run = () => executeProviderSubmission({ routeId: route.id, provider: browserProvider(form, { submitResponseMs: 1_500 }) });
			await expect(run()).rejects.toMatchObject({ name: "ProviderSubmissionUnknownExternalStateError" });
			expect(form.posts).toHaveLength(1);
			const [stored] = await AbuseRepository.listProviderRunsForReport(created.reportId);
			expect(stored?.executionStatus).toBe("unknown_external_state");
			expect((await AbuseRepository.getRoute(route.id))?.status).toBe("unknown_external_state");
			// A second execution must not post again.
			await run().catch(() => undefined);
			expect(form.posts).toHaveLength(1);
		} finally {
			form.server.stop(true);
		}
	}, 60_000);
});
