import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { SubmissionsEntity } from "../../../db/entities/submissions";
import { useTemporaryDatabase } from "../../../db/test_helpers";
import notchyAd from "../../../x_ads/fixtures/notchy_ad_post.json";
import { parseSyndicatedPost, type XPost } from "../../../x_ads/post";
import { buildXPostReportRequest } from "../../../x_ads/reporting";
import { AbuseRepository } from "../../repository";
import { resolveAbuseTarget } from "../../resolver";
import { dsaReporter } from "../kit/dsa_reporter";
import { mailedCodeFrom } from "../kit/mailed_code";
import { defineProvider } from "../kit/provider";
import { verifiedPrepare } from "../kit/testing";
import { executeProviderSubmission, ProviderSubmissionUnknownExternalStateError } from "../submission_execution";
import { ProviderSubmissionRetryLaterError, type ProviderSubmissionProvider } from "../submission_contracts";
import { X_DSA_PROVIDER } from "./definition";
import type { XDsaReport } from "./payload";
import type { XDsaSession, XDsaSubmitOutcome } from "./session";
import { prepareXDsaExternalSubmission as rawPrepareXDsaExternalSubmission, submitXDsaSubmission, xDsaDraft, type XDsaDependencies } from "./submission";

const prepareXDsaExternalSubmission = verifiedPrepare(xDsaDraft, rawPrepareXDsaExternalSubmission);

useTemporaryDatabase();

const originalSecret = process.env.ABUSE_TRACKING_TOKEN_SECRET;
beforeAll(() => { process.env.ABUSE_TRACKING_TOKEN_SECRET = "x-dsa-provider-test-secret-of-32-bytes"; });
afterAll(() => {
	if (originalSecret === undefined) delete process.env.ABUSE_TRACKING_TOKEN_SECRET;
	else process.env.ABUSE_TRACKING_TOKEN_SECRET = originalSecret;
});

const REPORTER = { DSA_REPORTER_NAME: "Samuel Scheit", DSA_REPORTER_COUNTRY: "Germany" };
/** The promoted post that sent readers to the notchy.* ClickFix kit. */
const AD = parseSyndicatedPost(notchyAd, new Date("2026-12-11T22:30:00Z"))!;

/** The X route of a case's post report, resolved as the worker resolves it; a post is reported once, so each case has its own. */
async function xRoute(submissionId: bigint, options: { post?: XPost; finding?: "phishing" | "malware"; observedUrl?: string } = {}) {
	const post = options.post ?? { ...AD, postId: submissionId.toString(), url: `https://x.com/joshraymond/status/${submissionId}` };
	await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: post.destinationUrl } }, dedupeKey: `x-dsa-${submissionId}` });
	const request = buildXPostReportRequest({ submissionId, sourceReportId: 1n, post, finding: options.finding ?? "malware", pageUrl: "https://notchy.fit/", confirmedAt: new Date("2026-12-11T21:40:00Z"), pixelIds: ["rlwi9"] });
	if (options.observedUrl) {
		request.targets[0]!.observedUrls = [options.observedUrl];
		request.observedUrls = [{ target: request.targets[0]!.normalizedTarget, urls: [options.observedUrl] }];
	}
	const report = await AbuseRepository.createReport({ request, reporter: {}, submissionId });
	const [target] = await AbuseRepository.listTargets(report.reportId);
	const resolved = await resolveAbuseTarget(target!);
	return { resolved, route: await AbuseRepository.upsertResolvedRoute(target!.id, resolved.routes.find((route) => route.providerRegistryKey === X_DSA_PROVIDER.key)!) };
}

/** A form that records what it was given; `outcome` is what the page shows after "Submit". */
function fakeForm(outcome: Partial<XDsaSubmitOutcome> = {}) {
	const resolved: XDsaSubmitOutcome = {
		confirmed: true,
		toasts: [],
		refusedFields: [],
		mainText: "Thank you We’ve received your report. We typically respond within a few days.",
		...outcome,
	};
	const calls: Array<{ step: string; email?: string; code?: string; report?: XDsaReport }> = [];
	const session: XDsaSession = {
		requestCode: async (email) => { calls.push({ step: "requestCode", email }); },
		fill: async (code, report) => { calls.push({ step: "fill", code, report }); },
		submit: async () => { calls.push({ step: "submit" }); return resolved; },
		close: async () => { calls.push({ step: "close" }); },
	};
	return { calls, session };
}

function provider(dependencies: XDsaDependencies): ProviderSubmissionProvider {
	const deps = { environment: REPORTER, ...dependencies };
	return defineProvider({
		definition: X_DSA_PROVIDER,
		draft: { prepare: (context) => xDsaDraft.prepare(context, deps), verify: (context) => xDsaDraft.verify(context, deps) },
		external: { prepare: (context, verified) => rawPrepareXDsaExternalSubmission(context, verified, deps), submit: submitXDsaSubmission },
	});
}

describe("X DSA notice", () => {
	test("an X account target is X's own: no abuse mailbox, only the DSA form, and only with its post", async () => {
		const { resolved } = await xRoute(389815957935100182n);
		expect(resolved.routes.map((route) => route.providerRegistryKey)).toEqual(["x_dsa"]);
		expect(prepareXDsaExternalSubmission).toBeDefined();
	});

	test("the account and its ad are reported once, verified by the code X mails, with the reporter the DSA requires", async () => {
		const { route } = await xRoute(389815957935100183n, { post: AD });
		const form = fakeForm();
		const requestedAt = new Date("2026-12-11T22:44:10Z");
		const reads: Date[] = [];
		await expect(executeProviderSubmission({
			routeId: route.id,
			provider: provider({ openSession: async () => form.session, readCode: async (at) => { reads.push(at); return "594136"; }, now: () => requestedAt }),
		})).resolves.toMatchObject({ outcome: "submitted" });

		expect(form.calls.map(({ step }) => step)).toEqual(["requestCode", "fill", "submit", "close"]);
		expect(form.calls[0]!.email).toBe("support@phishing.support");
		expect(reads).toEqual([requestedAt]);
		const report = form.calls[1]!.report!;
		expect(form.calls[1]!.code).toBe("594136");
		expect(report).toEqual({
			handle: "joshraymond",
			contentType: "ad",
			postUrls: ["https://x.com/joshraymond/status/2131440808431858085"],
			country: "Germany",
			subcategory: "Other",
			details: expect.stringContaining("Malware advertising: the promoted post https://x.com/joshraymond/status/2131440808431858085 by @joshraymond"),
			reporter: { name: "Samuel Scheit", email: "support@phishing.support" },
		});
		expect(report.details).toContain("Evidence: https://phishing.support/submissions/389815957935100183");
		expect(report.details.length).toBeLessThanOrEqual(X_DSA_PROVIDER.form.maximumDetailsLength);
		expect((await AbuseRepository.getRoute(route.id))?.status).toBe("submitted");
		// A replayed job files nothing more.
		await expect(executeProviderSubmission({ routeId: route.id, provider: provider({ openSession: async () => form.session, readCode: async () => "594136" }) })).resolves.toEqual({ outcome: "not_eligible" });
		expect(form.calls.filter(({ step }) => step === "submit")).toHaveLength(1);
	});

	test("a phishing post is reported as phishing; an ordinary post as a post", async () => {
		const post: XPost = { ...AD, ad: false, postId: "2131440808431858111", url: "https://x.com/joshraymond/status/2131440808431858111" };
		const { route } = await xRoute(389815957935100184n, { post, finding: "phishing" });
		const form = fakeForm();
		await executeProviderSubmission({ routeId: route.id, provider: provider({ openSession: async () => form.session, readCode: async () => "111111" }) });
		expect(form.calls[1]!.report).toMatchObject({ contentType: "post", subcategory: "Phishing", postUrls: [post.url] });
	});

	test("distinguishes field/policy rejections, transient rate-limit toasts, and ambiguous timeouts while putting real errors first (#80)", async () => {
		const late = await xRoute(389815957935100185n);
		const lateForm = fakeForm();
		await expect(executeProviderSubmission({ routeId: late.route.id, provider: provider({ openSession: async () => lateForm.session, readCode: async () => { throw new Error("X's verification code did not arrive in time."); } }) })).rejects.toThrow("did not arrive in time");
		expect(lateForm.calls.map(({ step }) => step)).toEqual(["requestCode", "close"]);
		expect((await AbuseRepository.getRoute(late.route.id))?.status).toBe("running");

		const longChrome = "Report illegal content ".repeat(40);

		// 1. Explicit refused fields settle provider_rejected and place refused fields ahead of page text.
		const refused = await xRoute(389815957935100186n);
		const refusedForm = fakeForm({
			confirmed: false,
			refusedFields: ["Username of the account you are reporting (Account not found)"],
			mainText: longChrome,
		});
		const refusedResult = await executeProviderSubmission({ routeId: refused.route.id, provider: provider({ openSession: async () => refusedForm.session, readCode: async () => "222222" }) });
		expect(refusedResult).toMatchObject({ outcome: "provider_rejected" });
		if (refusedResult.outcome === "provider_rejected") {
			expect(refusedResult.reason).toStartWith("X did not confirm the notice: refused fields: Username of the account you are reporting (Account not found)");
		}

		// 2. Explicit policy/validation toasts settle provider_rejected with toast first (never rate-limit replay).
		for (const [id, toast] of [
			[389815957935100189n, "This account is already suspended and cannot be reported."],
			[389815957935100198n, "File size limit exceeded"],
			[389815957935100199n, "Invalid URL provided"],
		] as const) {
			const policy = await xRoute(id);
			const policyForm = fakeForm({ confirmed: false, toasts: [toast], mainText: longChrome });
			const policyResult = await executeProviderSubmission({ routeId: policy.route.id, provider: provider({ openSession: async () => policyForm.session, readCode: async () => "222222" }) });
			expect(policyResult, toast).toMatchObject({ outcome: "provider_rejected" });
			if (policyResult.outcome === "provider_rejected") {
				expect(policyResult.reason, toast).toStartWith(`X did not confirm the notice: toasts: ${toast}`);
			}
		}

		// 3. Only explicit rate-limit refusals (without ambiguous/network wording) release the marker and defer via ProviderSubmissionRetryLaterError.
		for (const [id, toast] of [
			[389815957935100190n, "Too many requests. Please try again later."],
			[389815957935100192n, "Rate limit exceeded"],
			[389815957935100200n, "Too many submissions, please try again later"],
		] as const) {
			const limited = await xRoute(id);
			const limitedForm = fakeForm({ confirmed: false, toasts: [toast], mainText: longChrome });
			const limitedError = await executeProviderSubmission({ routeId: limited.route.id, provider: provider({ openSession: async () => limitedForm.session, readCode: async () => "222222" }) })
				.catch((error: unknown) => error);
			expect(limitedError, toast).toBeInstanceOf(ProviderSubmissionRetryLaterError);
			expect((limitedError as Error).message, toast).toContain(`toasts: ${toast}`);
			expect((await AbuseRepository.getRoute(limited.route.id))?.status, toast).toBe("running");
			expect((await AbuseRepository.getLatestProviderRunForRoute(limited.route.id))?.executionStatus, toast).toBe("starting");
		}

		// 4. Uncertain, network, unrecognized/generic, and progress toasts NEVER release the marker for replay and NEVER settle provider_rejected.
		for (const [id, toasts] of [
			[389815957935100193n, ["Something went wrong. Please try again later."]],
			[389815957935100194n, ["Network error while contacting server"]],
			[389815957935100201n, ["Network error while checking rate limit"]],
			[389815957935100202n, ["Failed to fetch"]],
			[389815957935100204n, ["Please check your internet connection"]],
			[389815957935100203n, ["An unexpected glitch occurred"]],
			[389815957935100195n, ["Request timed out"]],
			[389815957935100196n, ["Please wait..."]],
			[389815957935100197n, ["Submitting your report..."]],
		] as const) {
			const uncertain = await xRoute(id);
			const uncertainForm = fakeForm({ confirmed: false, toasts: [...toasts], mainText: "European Union (EU) Reporting Submit" });
			await expect(executeProviderSubmission({ routeId: uncertain.route.id, provider: provider({ openSession: async () => uncertainForm.session, readCode: async () => "222222" }) }), toasts[0])
				.rejects.toBeInstanceOf(ProviderSubmissionUnknownExternalStateError);
			expect((await AbuseRepository.getRoute(uncertain.route.id))?.status, toasts[0]).toBe("unknown_external_state");
		}

		// 5. Timeout with no confirmation, no toast, and no refused field stays unknown_external_state (never provider_rejected).
		const timedOut = await xRoute(389815957935100191n);
		const timedOutForm = fakeForm({
			confirmed: false,
			toasts: [],
			refusedFields: [],
			mainText: "European Union (EU) Reporting Submit",
		});
		await expect(executeProviderSubmission({ routeId: timedOut.route.id, provider: provider({ openSession: async () => timedOutForm.session, readCode: async () => "222222" }) }))
			.rejects.toBeInstanceOf(ProviderSubmissionUnknownExternalStateError);
		expect((await AbuseRepository.getRoute(timedOut.route.id))?.status).toBe("unknown_external_state");
	});

	test("a post of another account is no content of the reported one; without a reporter the notice waits for a person", async () => {
		const foreign = await xRoute(389815957935100187n, { observedUrl: "https://x.com/someoneelse/status/389815957935100187" });
		await expect(executeProviderSubmission({ routeId: foreign.route.id, provider: provider({}) })).resolves.toEqual({ outcome: "insufficient_evidence", reason: "x_dsa_requires_posts_of_the_reported_account" });

		const unnamed = await xRoute(389815957935100188n);
		const anonymous: ProviderSubmissionProvider = { ...provider({}), prepareSubmission: (context) => xDsaDraft.prepare(context, { environment: {} }) };
		await expect(executeProviderSubmission({ routeId: unnamed.route.id, provider: anonymous })).resolves.toMatchObject({ outcome: "needs_human" });
	});

	test("X's code is read from the subject of its own mail, in whatever language X wrote it", () => {
		const { codeMail } = X_DSA_PROVIDER;
		const mail = { from: "verify@x.com", subject: "594136 ist Ihr X-Bestätigungscode", body: "Bitte geben Sie diesen Bestätigungscode auf X ein, wenn Sie dazu aufgefordert werden: 594136" };
		expect(mailedCodeFrom(codeMail, mail)).toBe("594136");
		expect(mailedCodeFrom(codeMail, { ...mail, subject: "594136 is your X verification code" })).toBe("594136");
		expect(mailedCodeFrom(codeMail, { ...mail, from: "verify@x.com.evil.example" })).toBeUndefined();
		expect(mailedCodeFrom(codeMail, { ...mail, subject: "New login to your X account" })).toBeUndefined();
	});
});

describe("the DSA reporter", () => {
	test("is named by DSA_REPORTER_NAME and an EU member state, by name, with its code", () => {
		expect(dsaReporter(REPORTER)).toEqual({ name: "Samuel Scheit", country: "Germany", countryCode: "DE" });
		expect(dsaReporter({ DSA_REPORTER_NAME: " A ", DSA_REPORTER_COUNTRY: " Czechia " })).toEqual({ name: "A", country: "Czechia", countryCode: "CZ" });
		expect(dsaReporter({ DSA_REPORTER_NAME: "A", DSA_REPORTER_COUNTRY: "Switzerland" })).toBeUndefined();
		expect(dsaReporter({ DSA_REPORTER_NAME: "A", DSA_REPORTER_COUNTRY: "toString" })).toBeUndefined();
		expect(dsaReporter({ DSA_REPORTER_COUNTRY: "Germany" })).toBeUndefined();
		expect(dsaReporter({})).toBeUndefined();
	});
});
