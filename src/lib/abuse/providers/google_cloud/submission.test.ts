import { describe, expect, test } from "bun:test";

import { chromiumAvailable, launchTestChromium } from "../../../browser/task/test_helpers";
import { useTemporaryDatabase } from "../../../db/test_helpers";
import { raceTimeout } from "../../../util/async";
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
import { requeueGoogleCloudRunsRefusedForTheirPin } from "./requeue_never_sent";
import { requeueNeverSentProviderRuns } from "../../persistence/failed_submission_requeue";
import { recordEvent } from "../../persistence/shared";
import { getDb } from "../../../db";
import { abuseProviderRoutes, abuseProviderRuns, jobs } from "../../schema";
import { eq } from "drizzle-orm";
import { CAPTCHA_RETRY_MS } from "../kit/captcha";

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
			// The image rounds that failed left reCAPTCHA's challenge open: its page-wide overlay takes any
			// click outside the challenge (and closes it), and Fabric's token fallback does not close it.
			const overlay = document.createElement("div");
			overlay.className = "challenge-overlay";
			overlay.style.cssText = "width:100%;height:100%;position:fixed;top:0;left:0;z-index:2000000000;background-color:#fff;opacity:0.05";
			overlay.addEventListener("click", () => overlay.remove());
			document.body.append(overlay);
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
		const browser = await launchTestChromium();
		const record = { closed: false };
		browsers.push(record);
		browser.on("disconnected", () => { record.closed = true; onClose?.(); });
		return { page: await browser.newPage(), close: () => browser.close() };
	};
}

/** `open`, with `script` run in every document the page loads once its DOM is there. */
function withPageScript(open: NonNullable<GoogleCloudSubmissionDependencies["openPage"]>, script: () => void): NonNullable<GoogleCloudSubmissionDependencies["openPage"]> {
	return async () => {
		const session = await open();
		await session.page.evaluateOnNewDocument(`document.addEventListener("DOMContentLoaded", ${script.toString()})`);
		return session;
	};
}

/** A page-wide layer over the form, as reCAPTCHA's open challenge or a banner: it takes every click at the button. */
function coverTheForm() {
	const layer = document.createElement("div");
	layer.style.cssText = "width:100%;height:100%;position:fixed;top:0;left:0;z-index:2000000000;background-color:#fff;opacity:0.05";
	document.body.append(layer);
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
			// Anchor the abort to the form loading. On slow machines a fixed timer can
			// fire while Chromium is still starting, which is a different case below.
			const closed = Promise.withResolvers<void>();
			const open = launcher(browsers, closed.resolve);
			const provider = browserProvider(form, undefined, async () => {
				const session = await open();
				session.page.once("domcontentloaded", () => controller.abort());
				return session;
			});
			await expect(executeProviderSubmission({ routeId: route.id, provider, signal: controller.signal })).rejects.toThrow("Google Cloud abuse report submission was canceled.");
			expect(form.posts).toHaveLength(0);
			await raceTimeout(closed.promise, 5_000, () => new Error("The browser stayed open after cancellation."));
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

	test("a solved reCAPTCHA Google still asks again for hands the run back, with no third request: nothing was filed and the report is fine", async () => {
		const form = googleCloudForm(CAPTCHA_REQUIRED);
		try {
			const { route } = await googleCloudRoute();
			await expect(executeProviderSubmission({ routeId: route.id, provider: browserProvider(form) })).rejects.toMatchObject({
				name: "ProviderSubmissionNotSentError",
				message: "Google Cloud's captcha check refused our browser, so nothing was filed: it asked for the reCAPTCHA again after the solved one",
			});
			expect(form.posts).toHaveLength(2);
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("when the image rounds give no token, Fabric's token fallback is waited for and its token sent past the challenge left open", async () => {
		const form = googleCloudForm([CAPTCHA_REQUIRED, ACCEPTED], 300, { token: "bought-token", afterFallback: true });
		try {
			const { route } = await googleCloudRoute();
			// As on 2026-12-05: a click at the button's position would only close the challenge, and the form would send nothing.
			await expect(executeProviderSubmission({ routeId: route.id, provider: browserProvider(form, { submitResponseMs: 5_000 }) })).resolves.toMatchObject({ outcome: "submitted" });
			expect(form.posts).toHaveLength(2);
			expect(form.posts[1]).toMatchObject({ recaptchaCheckbox: "bought-token" });
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("a checkbox the solver fails on, or does not pass in time, hands the run back to be tried again: Google created no case and nothing is resent", async () => {
		const cases: Array<[{ failure: string } | { stuck: true }, { checkboxMs: number } | undefined, string]> = [
			[{ failure: "recaptcha: image grid not solved" }, undefined, "Google Cloud's captcha check refused our browser, so nothing was filed: Google Cloud's checkbox reCAPTCHA: the captcha solver failed (recaptcha: image grid not solved)"],
			[{ stuck: true }, { checkboxMs: 1_000 }, "Google Cloud's captcha check refused our browser, so nothing was filed: Google Cloud's checkbox reCAPTCHA: no token within 1 s (solving)"],
		];
		for (const [solver, timeouts, reason] of cases) {
			const form = googleCloudForm(CAPTCHA_REQUIRED, 300, solver);
			try {
				const { route } = await googleCloudRoute();
				const provider = browserProvider(form, timeouts);
				await expect(executeProviderSubmission({ routeId: route.id, provider })).rejects.toMatchObject({ name: "ProviderSubmissionNotSentError", message: reason, retryAfterMs: CAPTCHA_RETRY_MS });
				expect(form.posts).toHaveLength(1);
				expect((await AbuseRepository.getRoute(route.id))?.status).toBe("running");
			} finally {
				form.server.stop(true);
			}
		}
	}, 60_000);

	test("a click the page swallows sends nothing: the run is handed back with the browser closed, and its retry files once", async () => {
		const form = googleCloudForm(ACCEPTED);
		try {
			const { created, route } = await googleCloudRoute();
			const browsers: Array<{ closed: boolean }> = [];
			const covered = browserProvider(form, { submitResponseMs: 1_500 }, withPageScript(launcher(browsers), coverTheForm));
			const failure = await executeProviderSubmission({ routeId: route.id, provider: covered }).then(() => undefined, (error: unknown) => error);
			expect(failure).toMatchObject({
				name: "ProviderSubmissionNotSentError",
				message: "Google Cloud abuse form sent no request within 1.5 s of the click; nothing reached Google.",
			});
			expect(form.posts).toHaveLength(0);
			expect(browsers).toEqual([{ closed: true }]);
			await expectRetryable(created.reportId, route.id);
			const events = await AbuseRepository.listEvents(created.reportId);
			expect(events.map((event) => event.eventType)).toContain("provider_run.provider_submission_released");
			expect(events.map((event) => event.eventType)).not.toContain("provider_run.unknown_external_state");

			// The worker's retry resumes the same run and files the report once.
			await expect(executeProviderSubmission({ routeId: route.id, provider: browserProvider(form) })).resolves.toMatchObject({ outcome: "submitted" });
			expect(form.posts).toHaveLength(1);
			const runs = await AbuseRepository.listProviderRunsForReport(created.reportId);
			expect(runs.map((run) => run.executionStatus)).toEqual(["completed"]);
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("a Submit button with no clickable point sends nothing, and says why the click failed", async () => {
		const form = googleCloudForm(ACCEPTED);
		try {
			const { created, route } = await googleCloudRoute();
			const browsers: Array<{ closed: boolean }> = [];
			const hidden = browserProvider(form, { submitResponseMs: 1_000 }, withPageScript(launcher(browsers), () => {
				(document.querySelector(".submit-button") as HTMLElement).style.display = "none";
			}));
			const failure = await executeProviderSubmission({ routeId: route.id, provider: hidden }).then(() => undefined, (error: unknown) => error);
			expect(failure).toMatchObject({ name: "ProviderSubmissionNotSentError" });
			expect((failure as Error).message).toStartWith("Google Cloud abuse form sent no request within 1 s of the click (the click failed: ");
			expect(form.posts).toHaveLength(0);
			expect(browsers).toEqual([{ closed: true }]);
			await expectRetryable(created.reportId, route.id);
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("a browser lost while waiting for the form's request is ambiguous: nobody watched whether it left", async () => {
		const form = googleCloudForm(ACCEPTED);
		try {
			const { created, route } = await googleCloudRoute();
			let close: (() => Promise<void>) | undefined;
			const open = withPageScript(launcher(), coverTheForm);
			const provider = browserProvider(form, { submitResponseMs: 2_000 }, async () => {
				const session = await open();
				close = session.close;
				return session;
			});
			const losing = (async () => {
				while ((await AbuseRepository.listProviderRunsForReport(created.reportId))[0]?.executionStatus !== "submission_started") await Bun.sleep(25);
				await Bun.sleep(300);
				await close!();
			})();
			await expect(executeProviderSubmission({ routeId: route.id, provider })).rejects.toMatchObject({
				name: "ProviderSubmissionUnknownExternalStateError",
				message: expect.stringContaining("the browser was lost while waiting for its request"),
			});
			await losing;
			expect((await AbuseRepository.getRoute(route.id))?.status).toBe("unknown_external_state");
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	/** The failure the old provider recorded when the resend's click hit reCAPTCHA's overlay and sent nothing. */
	const NEVER_SENT = "Google Cloud abuse form sent no readable answer: Timed out after waiting 60000ms";
	/** What production's stranded routes were pinned to, and a draft no current definition reads. */
	const OLD_PIN = { providerDefinitionVersion: "2026-11-22.1", providerDefinitionHash: "0".repeat(64) };
	const OLD_DRAFT = { adapter: "google_cloud_form_v0", target: "sites.google.com" };

	/** A route stuck "maybe filed" by `failure` after its marker, created and drafted under an older definition. */
	async function stuckUnderOldDefinition(failure: string) {
		const created = await googleCloudRoute();
		const job = await AbuseRepository.enqueueJob({ jobType: "submit_provider", reportId: created.created.reportId, routeId: created.route.id, dedupeKey: `provider-submit:${created.route.id.toString()}` });
		expect((await AbuseRepository.claimNextJob("worker", 60_000, { jobTypes: ["submit_provider"] }))?.id).toBe(job.id);
		const failing = defineProvider({ definition: GOOGLE_CLOUD_PROVIDER, draft: googleCloudDraft, submit: async () => { throw new Error(failure); } });
		await expect(executeProviderSubmission({ routeId: created.route.id, provider: failing })).rejects.toMatchObject({ name: "ProviderSubmissionUnknownExternalStateError" });
		await AbuseRepository.markJobUnknownExternalState({ jobId: job.id, owner: "worker", error: failure });
		const [run] = await AbuseRepository.listProviderRunsForReport(created.created.reportId);
		const db = await getDb();
		db.update(abuseProviderRoutes).set(OLD_PIN).where(eq(abuseProviderRoutes.id, created.route.id)).run();
		db.update(abuseProviderRuns).set({ providerPayload: OLD_DRAFT }).where(eq(abuseProviderRuns.id, run!.id)).run();
		return { ...created, job, run: run! };
	}

	/** The worker claims the route's queued job and runs the current provider: its run, redrafted under the current definition, files once. */
	async function filesOnceUnderCurrentDefinition(form: ReturnType<typeof googleCloudForm>, stuck: Awaited<ReturnType<typeof stuckUnderOldDefinition>>) {
		const claimed = await AbuseRepository.claimNextJob("worker-2", 60_000, { jobTypes: ["submit_provider"] });
		expect(claimed?.routeId).toBe(stuck.route.id);
		await expect(executeProviderSubmission({ routeId: stuck.route.id, provider: browserProvider(form) })).resolves.toMatchObject({ outcome: "submitted", runId: stuck.run.id });
		expect(await AbuseRepository.getRoute(stuck.route.id)).toMatchObject({ status: "submitted", providerDefinitionVersion: GOOGLE_CLOUD_PROVIDER.version });
		const runs = await AbuseRepository.listProviderRunsForReport(stuck.created.reportId);
		expect(runs.map((run) => [run.id, run.executionStatus])).toEqual([[stuck.run.id, "completed"]]);
		expect(runs[0]!.providerPayload).not.toEqual(OLD_DRAFT);
		const events = await AbuseRepository.listEvents(stuck.created.reportId);
		expect(events.filter((event) => event.eventType === "provider_run.draft_refreshed")).toHaveLength(1);
		return claimed!;
	}

	test("a never-sent requeue pins the route to the current definition: its run, drafted under an older one, is redrafted and files once", async () => {
		const form = googleCloudForm(ACCEPTED);
		try {
			const neverSent = await stuckUnderOldDefinition(NEVER_SENT);
			// A request that left without an answer stays for a person, under its pin.
			const answerLost = await stuckUnderOldDefinition("Google Cloud abuse form sent the report but gave no readable answer: Timed out after waiting 60000ms");
			const repair = { provider: GOOGLE_CLOUD_PROVIDER, neverSentFailure: NEVER_SENT, reason: "google_cloud_resend_overlay" };

			expect(await requeueNeverSentProviderRuns(repair)).toEqual([neverSent.route.id]);
			expect(await AbuseRepository.getRoute(neverSent.route.id)).toMatchObject({ status: "queued", providerDefinitionVersion: GOOGLE_CLOUD_PROVIDER.version, providerDefinitionHash: GOOGLE_CLOUD_PROVIDER.contentHash });
			expect(await AbuseRepository.getProviderRun(neverSent.run.id)).toMatchObject({ executionStatus: "starting", failureReason: null });
			const events = await AbuseRepository.listEvents(neverSent.created.reportId);
			expect(events.find((event) => event.eventType === "provider_run.requeued_never_sent")?.data).toEqual({ providerRegistryKey: "google_cloud", failureReason: NEVER_SENT, reason: "google_cloud_resend_overlay" });
			expect(events.find((event) => event.data.reason === "google_cloud_resend_overlay_requeued")?.data).toEqual({
				from: "unknown_external_state",
				to: "queued",
				reason: "google_cloud_resend_overlay_requeued",
				repinned: { from: OLD_PIN.providerDefinitionVersion, to: GOOGLE_CLOUD_PROVIDER.version },
			});
			expect(await AbuseRepository.getRoute(answerLost.route.id)).toMatchObject({ status: "unknown_external_state", ...OLD_PIN });
			expect(await requeueNeverSentProviderRuns(repair)).toEqual([]);

			// The route's own job, out of reconciliation, is the one the worker claims; the executor's pin check passes.
			expect((await filesOnceUnderCurrentDefinition(form, neverSent)).id).toBe(neverSent.job.id);
			expect(form.posts).toHaveLength(1);
		} finally {
			form.server.stop(true);
		}
	}, 60_000);

	test("the repair of never-sent runs refused for their pin requeues exactly those under the current definition, once, and each files once", async () => {
		const form = googleCloudForm(ACCEPTED);
		try {
			const db = await getDb();
			// As the #19 repair left a route before requeues pinned: run `starting`, route `queued` under its old
			// pin, its job queued again; the worker then ran it, and the executor refused the route for its pin.
			const refusedForPin = async (failure = NEVER_SENT) => {
				const stuck = await stuckUnderOldDefinition(failure);
				db.update(abuseProviderRuns).set({ executionStatus: "starting", failureReason: null }).where(eq(abuseProviderRuns.id, stuck.run.id)).run();
				db.update(abuseProviderRoutes).set({ status: "queued" }).where(eq(abuseProviderRoutes.id, stuck.route.id)).run();
				recordEvent(db, { reportId: stuck.created.reportId, targetId: stuck.route.targetId, routeId: stuck.route.id, runId: stuck.run.id, eventType: "provider_run.requeued_never_sent", data: { providerRegistryKey: "google_cloud", failureReason: failure } });
				await expect(executeProviderSubmission({ routeId: stuck.route.id, provider: browserProvider(form) })).resolves.toEqual({ outcome: "not_eligible" });
				db.update(jobs).set({ status: "completed", unknownExternalState: false }).where(eq(jobs.id, stuck.job.id)).run();
				expect(await AbuseRepository.getRoute(stuck.route.id)).toMatchObject({ status: "needs_human", ...OLD_PIN });
				return stuck;
			};
			const stranded = await refusedForPin();
			const clickNeverDispatched = await refusedForPin("Node is either not clickable or not an Element");
			// Refused for its pin with no never-sent requeue before it: never ran under this provider.
			const neverRan = await googleCloudRoute();
			db.update(abuseProviderRoutes).set(OLD_PIN).where(eq(abuseProviderRoutes.id, neverRan.route.id)).run();
			await expect(executeProviderSubmission({ routeId: neverRan.route.id, provider: browserProvider(form) })).resolves.toEqual({ outcome: "not_eligible" });
			// Its run no longer `starting`: whatever happened since, a person decides.
			const settledSince = await refusedForPin();
			db.update(abuseProviderRuns).set({ executionStatus: "failed" }).where(eq(abuseProviderRuns.id, settledSince.run.id)).run();
			// Another route or run event after the refusal: no longer exactly the stranded shape.
			const touchedSince = await refusedForPin();
			recordEvent(db, { reportId: touchedSince.created.reportId, targetId: touchedSince.route.targetId, routeId: touchedSince.route.id, eventType: "route.operator_note", data: {} });

			expect(await requeueGoogleCloudRunsRefusedForTheirPin()).toEqual([stranded.route.id, clickNeverDispatched.route.id]);
			for (const requeued of [stranded, clickNeverDispatched]) {
				expect(await AbuseRepository.getRoute(requeued.route.id)).toMatchObject({ status: "queued", providerDefinitionVersion: GOOGLE_CLOUD_PROVIDER.version, providerDefinitionHash: GOOGLE_CLOUD_PROVIDER.contentHash });
				const events = await AbuseRepository.listEvents(requeued.created.reportId);
				expect(events.find((event) => event.data.reason === "google_cloud_never_sent_repinned_requeued")?.data).toEqual({
					from: "needs_human",
					to: "queued",
					reason: "google_cloud_never_sent_repinned_requeued",
					repinned: { from: OLD_PIN.providerDefinitionVersion, to: GOOGLE_CLOUD_PROVIDER.version },
				});
			}
			for (const untouched of [neverRan, settledSince, touchedSince]) {
				expect(await AbuseRepository.getRoute(untouched.route.id)).toMatchObject({ status: "needs_human", ...OLD_PIN });
			}
			expect(await requeueGoogleCloudRunsRefusedForTheirPin()).toEqual([]);

			// Each gets one new job, which the worker claims; its run is redrafted and files once.
			await filesOnceUnderCurrentDefinition(form, stranded);
			await filesOnceUnderCurrentDefinition(form, clickNeverDispatched);
			expect(await AbuseRepository.claimNextJob("worker-2", 60_000, { jobTypes: ["submit_provider"] })).toBeUndefined();
			expect(form.posts).toHaveLength(2);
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
			await expect(run()).rejects.toMatchObject({
				name: "ProviderSubmissionUnknownExternalStateError",
				message: "Google Cloud abuse form sent the report but gave no readable answer: Timed out after waiting 1500ms",
			});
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
