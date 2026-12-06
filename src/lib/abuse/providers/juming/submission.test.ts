import { describe, expect, test } from "bun:test";
import { useTemporaryDatabase } from "../../../db/test_helpers";

import { CaptchaError } from "../../../browser/captcha_state";
import { serviceContactPhone } from "../../../network/service_identity";
import { sha256Hex } from "../../../util/hash";
import type { AbuseArtifact } from "../../schema";
import { mailedCodeFrom } from "../kit/mailed_code";
import { verifiedPrepare } from "../kit/testing";
import { ProviderSubmissionNeedsHumanError, ProviderSubmissionNotSentError, ProviderSubmissionRejectedError, ProviderSubmissionRetryLaterError } from "../submission_contracts";
import { getProviderSubmissionProviderForMailbox, getProviderSubmissionProviderForRegistrarId } from "../submission_registry_default";
import { JUMING_PROVIDER } from "./definition";
import { jumingProvider } from "./index";
import { buildJumingSubmissionPayload, jumingComplaintKind, storedJumingSubmissionPayload } from "./payload";
import {
	jumingComplaintBody,
	jumingDraft,
	prepareJumingExternalSubmission as rawPrepareJumingExternalSubmission,
	requestJumingCodeOnPage,
	submitJumingSubmission,
	type JumingDependencies,
	type JumingResponse,
	type JumingSession,
	type JumingUpload,
} from "./submission";

// Code mailbox leases and claimed code mails live in `abuse_locks`.
useTemporaryDatabase();

const prepareJumingExternalSubmission = verifiedPrepare(jumingDraft, rawPrepareJumingExternalSubmission);

// A minimal valid PNG: the evidence contract checks the magic bytes and digest.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
function pngArtifact(id: bigint, bytes: Buffer = PNG, name = "website.png"): AbuseArtifact {
	return { id, reportId: 9n, name, kind: "user_evidence_original", mimeType: "image/png", sha256: sha256Hex(bytes), size: bytes.byteLength, blob: bytes, metadata: {}, createdAt: new Date() } as unknown as AbuseArtifact;
}
const artifact = pngArtifact(77n);

const SUBMISSION = 387603326155363971n;
const CASE_PAGE = `https://phishing.support/submissions/${SUBMISSION.toString()}`;
const PHONE = "+49 89 1234567";
const ENVIRONMENT = { ABUSE_REPORTER_PHONE: PHONE };

/** The first report of production issue #13: investiamgo.cc, an IAMGOLD imitation registered at Juming. */
function routeContext(options: { allegationCategory?: "phishing" | "malware"; legalBrandUrl?: string | null; target?: string; observedUrls?: string[]; evidenceArtifacts?: AbuseArtifact[]; version?: string; targetType?: string } = {}) {
	return async () => ({
		route: { id: 5n, routeType: "provider_submission", providerRegistryKey: "juming", providerDefinitionVersion: options.version ?? JUMING_PROVIDER.version, providerDefinitionHash: JUMING_PROVIDER.contentHash },
		report: {
			id: 9n,
			submissionId: SUBMISSION,
			allegationCategory: options.allegationCategory ?? "phishing",
			legalBrandUrl: options.legalBrandUrl === undefined ? "https://www.iamgold.com/" : options.legalBrandUrl,
			description: "Captured evidence indicates that investiamgo.cc impersonates IAMGOLD: the page displays \"Welcome To IAMGOLD\" while using a domain unrelated to IAMGOLD's official iamgold.com domain.",
		},
		target: { normalizedTarget: options.target ?? "investiamgo.cc", targetType: options.targetType ?? "domain", observedUrls: options.observedUrls ?? ["https://investiamgo.cc/register?invitation_code=81453"] },
		evidenceArtifacts: options.evidenceArtifacts ?? [artifact],
		targets: [],
	}) as never;
}

type Call = { kind: "post"; path: string; data: Record<string, string> } | { kind: "upload"; file: JumingUpload } | { kind: "code"; email: string };

function jumingApi(responses: { upload?: () => JumingResponse; code?: () => JumingResponse; post?: (path: string) => JumingResponse }) {
	const calls: Call[] = [];
	let closed = 0;
	let opened = 0;
	const session: JumingSession = {
		post: async (path, data) => {
			calls.push({ kind: "post", path, data });
			if (!responses.post) throw new Error(`unexpected Juming post ${path}`);
			return responses.post(path);
		},
		upload: async (file) => {
			calls.push({ kind: "upload", file });
			if (!responses.upload) throw new Error("unexpected Juming upload");
			return responses.upload();
		},
		requestCode: async (email) => {
			calls.push({ kind: "code", email });
			if (!responses.code) throw new Error("unexpected Juming code request");
			return responses.code();
		},
		close: async () => { closed++; },
	};
	return { calls, session, openSession: async () => { opened++; return session; }, closed: () => closed, opened: () => opened };
}

// Juming's answers of 2026-12-06.
const UPLOADED = () => ({ code: 1, msg: "上传成功!", data: "user/0/jubao/20261206165240SUHlFcTe4zExkx2WVr.png" });
const CODE_SENT = () => ({ code: "1", msg: "发送成功", data: "" });

function prepareDraft(options: Parameters<typeof routeContext>[0] = {}, environment: Record<string, string | undefined> = ENVIRONMENT) {
	return jumingDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: routeContext(options), environment });
}

async function readyPayload(options: Parameters<typeof routeContext>[0] = {}) {
	const prepared = await prepareDraft(options);
	if (prepared.outcome !== "ready") throw new Error(`not ready: ${prepared.reason}`);
	return prepared.payload;
}

describe("Juming abuse complaint form", () => {
	test("Juming's registrar ID and RDAP mailbox select its form, and nothing else does", () => {
		expect(getProviderSubmissionProviderForRegistrarId(3758)?.definition.key).toBe("juming");
		for (const registrarId of [3757, 3759]) expect(getProviderSubmissionProviderForRegistrarId(registrarId)?.definition.key).not.toBe("juming");
		expect(getProviderSubmissionProviderForMailbox("ymn@juming.com")?.definition.key).toBe("juming");
		expect(getProviderSubmissionProviderForMailbox("service@juming.com")?.definition.key).not.toBe("juming");
	});

	test("a phishing report uploads its screenshot and reads the mailed code before the marker, then files one tj_zxts with every field the form sends", async () => {
		const payload = await readyPayload();
		expect(storedJumingSubmissionPayload(payload)).toMatchObject({
			target: { host: "investiamgo.cc", domain: "investiamgo.cc", observedUrl: "https://investiamgo.cc/register?invitation_code=81453" },
			report: { kind: "phishing", legitimateWebsite: "https://www.iamgold.com/" },
			reporter: { phone: PHONE },
			evidence: { artifactId: "77", mimeType: "image/png" },
		});

		const api = jumingApi({ upload: UPLOADED, code: CODE_SENT, post: () => ({ code: 1, msg: "ok", data: "JB20261206001" }) });
		const codeRequests: Date[] = [];
		const deps: JumingDependencies = {
			openSession: api.openSession,
			loadRouteContext: routeContext(),
			environment: ENVIRONMENT,
			getArtifact: async () => artifact,
			readCode: async (requestedAt) => { codeRequests.push(requestedAt); return "713315"; },
			now: () => new Date("2026-12-06T08:44:00Z"),
		};
		const preflight = await prepareJumingExternalSubmission({ routeId: 5n, payload }, deps);
		expect(api.calls.map((call) => call.kind)).toEqual(["upload", "code"]);
		expect(api.calls[0]).toEqual({ kind: "upload", file: { filename: expect.stringMatching(/\.png$/), mimeType: "image/png", base64: PNG.toString("base64") } });
		expect(api.calls[1]).toEqual({ kind: "code", email: "support@phishing.support" });
		// The mailbox is searched from the moment the code was asked for.
		expect(codeRequests).toEqual([new Date("2026-12-06T08:44:00Z")]);

		const success = await submitJumingSubmission({ routeId: 5n, payload }, preflight);
		const submitted = api.calls[2]!;
		expect(submitted).toMatchObject({ kind: "post", path: "/qt/tj_zxts" });
		const data = (submitted as { data: Record<string, string> }).data;
		expect(data).toEqual({
			sf: "2",
			tslx: "2",
			email: "support@phishing.support",
			code: "713315",
			lxdh: PHONE,
			// The second checkbox on the page: "fraud or phishing site / counterfeit site".
			"jblx[1]": "欺诈钓鱼网站/仿冒网站",
			sm: expect.any(String),
			hfwz: "https://www.iamgold.com/",
			file: "",
			"jbym_fj[0]": "user/0/jubao/20261206165240SUHlFcTe4zExkx2WVr.png",
			yms_info: JSON.stringify({ "investiamgo.cc": "https://investiamgo.cc/register?invitation_code=81453" }),
		});
		expect(data.sm).toStartWith("A suspected phishing or fraud domain report is being submitted to Juming for investiamgo.cc.");
		// The link travels in `yms_info`; the text says the form names it.
		expect(data.sm).toContain("The submitted form identifies one observed URL.");
		expect(data.sm.length).toBeLessThanOrEqual(JUMING_PROVIDER.maximumDescriptionLength);
		expect(api.calls).toHaveLength(3);
		await preflight.dispose?.();
		expect(api.closed()).toBe(1);
		expect(success).toEqual({
			confirmationId: "JB20261206001",
			confirmationText: "Juming accepted the complaint (receipt JB20261206001).",
			finalUrl: "https://www.juming.com/jubao_dyjb.htm",
			submittedTargets: ["investiamgo.cc"],
		});
	});

	test("a subdomain files the registered domain Juming holds, with the host's URL; the text names the host", async () => {
		const payload = storedJumingSubmissionPayload(await readyPayload({ target: "www.metafinance.cc", observedUrls: ["https://www.metafinance.cc/login"], legalBrandUrl: "https://www.meta.com/" }))!;
		const body = jumingComplaintBody(payload, "123456", ["a.png"]);
		expect(JSON.parse(body.yms_info!)).toEqual({ "metafinance.cc": "https://www.metafinance.cc/login" });
		expect(body.sm).toContain("www.metafinance.cc");
	});

	test("malware files as 'other', the fourth checkbox, and a report without a brand names the case page as its legitimate website", async () => {
		const payload = storedJumingSubmissionPayload(await readyPayload({ allegationCategory: "malware", legalBrandUrl: null }))!;
		expect(payload.report).toMatchObject({ kind: "malware", legitimateWebsite: CASE_PAGE });
		const body = jumingComplaintBody(payload, "123456", ["a.png", "b.png"]);
		expect(body["jblx[3]"]).toBe("其他");
		expect(Object.keys(body).filter((key) => key.startsWith("jblx"))).toEqual(["jblx[3]"]);
		expect(body.hfwz).toBe(CASE_PAGE);
		expect([body["jbym_fj[0]"], body["jbym_fj[1]"]]).toEqual(["a.png", "b.png"]);
		expect(body.sm).toStartWith("A suspected malware");
	});

	test("every allegation other than malware files as phishing", () => {
		expect(jumingComplaintKind("malware")).toBe("malware");
		for (const category of ["phishing", "fraud", undefined]) expect(jumingComplaintKind(category)).toBe("phishing");
	});

	test("nothing is drafted without a domain target, an observed URL, a fitting screenshot, or the pinned definition", async () => {
		expect(await prepareDraft({ targetType: "ip" })).toEqual({ outcome: "insufficient_evidence", reason: "juming_requires_a_domain_target" });
		expect(await prepareDraft({ observedUrls: [] })).toEqual({ outcome: "insufficient_evidence", reason: "juming_requires_an_observed_url" });
		expect(await prepareDraft({ evidenceArtifacts: [] })).toEqual({ outcome: "insufficient_evidence", reason: "juming_requires_a_screenshot" });
		const oversized = Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024)]);
		expect(await prepareDraft({ evidenceArtifacts: [pngArtifact(78n, oversized)] })).toEqual({ outcome: "insufficient_evidence", reason: "juming_requires_a_screenshot" });
		expect(await prepareDraft({ version: "2026-12-05.1" })).toEqual({ outcome: "insufficient_evidence", reason: "juming_provider_definition_pin_mismatch" });
	});

	test("without a configured phone in international format the route waits for a person, who is told what to set", async () => {
		const message = "Juming's complaint form requires a contact phone: set ABUSE_REPORTER_PHONE to the service's phone number in international format (+49 …).";
		// Unset, blank, and the malformed values an env file produces (a stray quote, a national number, letters).
		for (const phone of [undefined, "", "   ", "\"+49 106 12345678", "0151 2345678", "+49 (0) 89 123", "+0 89 1234567", "+49 call me", "+1 234"]) {
			await expect(prepareDraft({}, { ABUSE_REPORTER_PHONE: phone })).rejects.toThrow(new ProviderSubmissionNeedsHumanError(message));
		}
		// The other refusals come first: a person cannot fix them with configuration.
		expect(await prepareDraft({ observedUrls: [] }, {})).toEqual({ outcome: "insufficient_evidence", reason: "juming_requires_an_observed_url" });
	});

	test("the configured phone is trimmed and kept as written, and a draft whose phone the configuration no longer names fails verification", async () => {
		const prepared = await prepareDraft({}, { ABUSE_REPORTER_PHONE: "  +49-89-1234567 \n" });
		expect(prepared.outcome === "ready" && prepared.payload.reporter).toEqual({ phone: "+49-89-1234567" });
		const payload = await readyPayload();
		await expect(jumingDraft.verify({ routeId: 5n, payload }, { loadRouteContext: routeContext(), environment: { ABUSE_REPORTER_PHONE: "+49 30 7654321" } } as never)).rejects.toThrow("no longer matches the report");
	});

	test("Juming's named refusals are known rejections; an accepted complaint without a receipt is still accepted", async () => {
		const payload = await readyPayload();
		const submit = (response: JumingResponse) => submitJumingSubmission({ routeId: 5n, payload }, { state: { session: jumingApi({ post: () => response }).session, code: "713315", files: ["a.png"] } });
		// Its refusals of the code filed nothing: the run retries with a fresh one (production 2026-12-06, routes 387917613168070656 and 387917621690896389).
		for (const msg of ["抱歉！邮箱验证码不正确或已失效", "验证码错误", "邮箱验证码已失效"]) {
			await expect(submit({ code: -1, msg })).rejects.toThrow(new ProviderSubmissionNotSentError(`Juming refused its mailed code, so it filed nothing: ${msg} (code -1)`));
		}
		await expect(submit({ code: -1, msg: "请上传举报截图" })).rejects.toThrow(new ProviderSubmissionRejectedError("Juming rejected the report: 请上传举报截图 (code -1)"));
		await expect(submit({ code: "0" })).rejects.toThrow(new ProviderSubmissionRejectedError("Juming rejected the report: no message (code 0)"));
		expect(await submit({ code: "1", msg: "ok" })).toEqual({ confirmationText: "Juming accepted the complaint.", finalUrl: JUMING_PROVIDER.pageUrl, submittedTargets: ["investiamgo.cc"] });
		expect((await submit({ code: 1, data: 20261206001 })).confirmationId).toBe("20261206001");
	});

	test("submit never runs without the preflight's session, code, and uploaded screenshot, nor for a malformed draft", async () => {
		const payload = await readyPayload();
		const api = jumingApi({ post: () => ({ code: 1, data: "JB1" }) });
		for (const state of [{ code: "713315", files: ["a.png"] }, { session: api.session, code: "", files: ["a.png"] }, { session: api.session, code: "713315", files: [] }, undefined]) {
			await expect(submitJumingSubmission({ routeId: 5n, payload }, { state })).rejects.toThrow("prepared verification code");
		}
		expect(api.calls).toEqual([]);
		await expect(submitJumingSubmission({ routeId: 5n, payload: { ...payload, adapter: "gname_abuse_complaint_v1" } }, { state: { session: api.session, code: "713315", files: ["a.png"] } }))
			.rejects.toThrow("malformed");
	});

	test("every preflight failure happens before the marker and closes its browser: a refused upload, a code Juming will not send, a code that never arrives, a changed screenshot", async () => {
		const payload = await readyPayload();
		const run = (api: ReturnType<typeof jumingApi>, overrides: Partial<JumingDependencies> = {}) => prepareJumingExternalSubmission({ routeId: 5n, payload }, {
			openSession: api.openSession,
			loadRouteContext: routeContext(),
			environment: ENVIRONMENT,
			getArtifact: async () => artifact,
			readCode: async () => "713315",
			...overrides,
		});

		// "文件上传失败:文件过小!": Juming refuses tiny files.
		const refusedUpload = jumingApi({ upload: () => ({ code: -1, msg: "文件上传失败:文件过小!" }) });
		await expect(run(refusedUpload)).rejects.toThrow("Juming screenshot upload failed: 文件上传失败:文件过小! (code -1)");
		expect(refusedUpload.closed()).toBe(1);
		for (const data of [undefined, "", { path: "a.png" }]) {
			const noPath = jumingApi({ upload: () => ({ code: 1, data }) });
			await expect(run(noPath)).rejects.toThrow("Juming screenshot upload failed");
			expect(noPath.calls.map((call) => call.kind)).toEqual(["upload"]);
		}

		const noCode = jumingApi({ upload: UPLOADED, code: () => ({ code: -1, msg: "邮箱格式错误" }) });
		await expect(run(noCode)).rejects.toThrow("Juming did not send its verification code: 邮箱格式错误 (code -1)");
		expect(noCode.closed()).toBe(1);
		const refusedToken = jumingApi({ upload: UPLOADED, code: () => ({ code: -113, msg: "抱歉，验证失败请重新完成滑动验证！" }) });
		await expect(run(refusedToken)).rejects.toThrow("Juming did not send its verification code: 抱歉，验证失败请重新完成滑动验证！ (code -113)");
		expect(refusedToken.closed()).toBe(1);

		const silent = jumingApi({ upload: UPLOADED, code: CODE_SENT });
		await expect(run(silent, { readCode: async () => { throw new Error("Juming's verification code did not arrive in time."); } })).rejects.toThrow("did not arrive in time");
		expect(silent.closed()).toBe(1);
		expect(silent.calls.some((call) => call.kind === "post")).toBe(false);

		const changed = jumingApi({ upload: UPLOADED, code: CODE_SENT });
		await expect(run(changed, { getArtifact: async () => pngArtifact(77n, Buffer.concat([PNG, Buffer.from([2])])) })).rejects.toThrow("no longer matches");
		// The artifact is checked before a browser opens.
		expect(changed.opened()).toBe(0);
	});

	test("a stored draft from another definition, kind, phone, or with an overlong text is refused", async () => {
		const payload = await readyPayload();
		const stored = storedJumingSubmissionPayload(payload)!;
		expect(stored).toBeDefined();
		expect(storedJumingSubmissionPayload({ ...payload, definition: { version: "2026-12-05.1", contentHash: "x" } })).toBeUndefined();
		expect(storedJumingSubmissionPayload({ ...payload, report: { ...stored.report, kind: "spam" } })).toBeUndefined();
		expect(storedJumingSubmissionPayload({ ...payload, report: { ...stored.report, description: "x".repeat(1_001) } })).toBeUndefined();
		expect(storedJumingSubmissionPayload({ ...payload, report: { ...stored.report, legitimateWebsite: "" } })).toBeUndefined();
		expect(storedJumingSubmissionPayload({ ...payload, reporter: { phone: "0151 2345678" } })).toBeUndefined();
		expect(storedJumingSubmissionPayload({ ...payload, reporter: undefined })).toBeUndefined();
		expect(storedJumingSubmissionPayload({ ...payload, evidence: undefined })).toBeUndefined();
		expect(storedJumingSubmissionPayload({ ...payload, target: { ...stored.target, observedUrl: "https://other.example/" } })).toBeUndefined();
		const base = { target: "investiamgo.cc", observedUrl: "https://investiamgo.cc/", description: "x".repeat(40), legitimateWebsite: CASE_PAGE, phone: PHONE, evidence: stored.evidence };
		expect(buildJumingSubmissionPayload(base)).toBeDefined();
		expect(buildJumingSubmissionPayload({ ...base, observedUrl: "https://other.example/" })).toBeUndefined();
		expect(buildJumingSubmissionPayload({ ...base, phone: undefined })).toBeUndefined();
		expect(buildJumingSubmissionPayload({ ...base, legitimateWebsite: "" })).toBeUndefined();
		expect(buildJumingSubmissionPayload({ ...base, evidence: null })).toBeUndefined();
	});

	test("the preview is the complaint text Juming receives", () => {
		const preview = jumingProvider.buildReportPreview!({ target: "investiamgo.cc", observedUrls: ["https://investiamgo.cc/"], description: "The page imitates IAMGOLD.", allegationCategory: "phishing" });
		expect(preview).toStartWith("A suspected phishing or fraud domain report is being submitted to Juming for investiamgo.cc.");
	});

	test("Juming's mail is tied to its route by receipt number", () => {
		const ids = jumingProvider.inboundMail!.confirmationIds!;
		expect(ids("您的本次投诉已提交成功！投诉案件回执编号JB20261206001您可输入案件回执编号检索处理进度。")).toEqual(["JB20261206001"]);
		expect(ids("回执编号：20261206-0001，回执编号: 20261206-0001")).toEqual(["20261206-0001"]);
		// The code mail names no receipt.
		expect(ids("尊敬的用户，您好！您的验证码是：713315 [有效期为10分钟]")).toEqual([]);
		expect(jumingProvider.inboundMail!.senderDomains).toEqual(["juming.com", "chaicp.com"]);
	});
});

/**
 * Juming's form page as the code request sees it: the page's jQuery, the
 * "发送验证码" button, and the `data-captcha-state` Fabric's solver writes on
 * the document. Each look of the captcha wait plays the next step: the
 * solver's state changes, and the requests jQuery completes.
 */
type PageStep = { captcha?: "solving" | "solved" | "failed"; detail?: string; completes?: { url?: string; status?: number; body: string }[] };
function jumingFormPage(steps: PageStep[], page: { jquery?: boolean; button?: boolean } = {}) {
	const clicks: string[] = [];
	const emails: string[] = [];
	const attributes = new Map<string, string>();
	const observers: ((records: unknown[]) => void)[] = [];
	let ajaxComplete: ((event: unknown, xhr: { status: number; responseText: string }, settings: { url: string }) => void) | undefined;
	const jquery = Object.assign((selector: unknown) => ({
		length: selector === ".jb_fsyzm" && page.button === false ? 0 : 1,
		val: (value: string) => { emails.push(value); },
		trigger: (event: string) => { clicks.push(`${String(selector)} ${event}`); },
		off: () => ({ on: (_events: string, handler: typeof ajaxComplete) => { ajaxComplete = handler; } }),
	}), { ajax: () => undefined });
	const pageWindow = { layui: page.jquery === false ? {} : { jquery }, addEventListener: () => undefined };
	const pageDocument = { documentElement: { getAttribute: (name: string) => attributes.get(name) ?? null } };
	class PageMutationObserver {
		constructor(callback: (records: unknown[]) => void) { observers.push(callback); }
		observe() {}
	}
	let played = 0;
	const play = () => {
		const step = steps[played++];
		if (!step) return;
		if (step.captcha) {
			attributes.set("data-captcha-state", step.captcha);
			attributes.set("data-captcha-detail", step.detail ?? "");
			for (const observer of observers) observer([{}]);
		}
		for (const request of step.completes ?? []) ajaxComplete?.({}, { status: request.status ?? 200, responseText: request.body }, { url: request.url ?? "https://www.juming.com/qt/zxts_fayxyz" });
	};
	const globals = globalThis as Record<string, unknown>;
	return {
		clicks,
		emails,
		page: {
			evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
				// The captcha probe's one argument names its token and widget selectors.
				if (args.length === 1 && typeof args[0] === "object" && args[0] !== null && "widget" in args[0]) play();
				const saved = { window: globals.window, document: globals.document, MutationObserver: globals.MutationObserver };
				Object.assign(globals, { window: pageWindow, document: pageDocument, MutationObserver: PageMutationObserver });
				try {
					return fn(...args);
				} finally {
					Object.assign(globals, saved);
				}
			},
		} as never,
	};
}

describe("one Juming submission at a time holds the code mailbox", () => {
	test("production 2026-12-06: a second run's code request waits until the first has filed, instead of voiding its code", async () => {
		const payload = await readyPayload();
		const prepare = (api: ReturnType<typeof jumingApi>, context: { routeId: bigint; runId: bigint }) => prepareJumingExternalSubmission({ ...context, payload }, {
			openSession: api.openSession,
			loadRouteContext: routeContext(),
			environment: ENVIRONMENT,
			getArtifact: async () => artifact,
			readCode: async () => "713315",
		});
		const first = jumingApi({ upload: UPLOADED, code: CODE_SENT });
		const held = await prepare(first, { routeId: 387917613168070656n, runId: 1n });
		const second = jumingApi({ upload: UPLOADED, code: CODE_SENT });
		const waiting = await prepare(second, { routeId: 387917621690896389n, runId: 2n }).catch((caught: unknown) => caught);
		expect(waiting).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect(waiting).toMatchObject({ retryAfterMs: 60_000, message: `Another submission holds Juming's code mailbox ${JUMING_PROVIDER.reporter.email}; this one waits for it.` });
		expect(second.opened()).toBe(0);
		expect(second.calls).toEqual([]);

		await held.dispose?.();
		expect(first.closed()).toBe(1);
		const next = await prepare(second, { routeId: 387917621690896389n, runId: 2n });
		expect(second.calls.map((call) => call.kind)).toEqual(["upload", "code"]);
		await next.dispose?.();
	});
});

describe("Juming's code request on its form page", () => {
	// Each look takes a second; the bound is the production one.
	const clock = () => {
		let ms = 0;
		return { now: () => ms, sleep: async (wait: number) => { ms += wait; }, pollMs: 1_000 };
	};
	const SENT = JSON.stringify({ code: "1", msg: "发送成功", data: "" });
	const REFUSED = JSON.stringify({ code: -113, msg: "抱歉，验证失败请重新完成滑动验证！" });

	test("one click; the solver passes the slider, the page posts the request itself, and its answer is the result", async () => {
		const form = jumingFormPage([
			{},
			{ captcha: "solving", detail: "juming-slider" },
			{ captcha: "solving", detail: "juming-slider", completes: [{ url: "https://www.juming.com/captcha/verify", body: "{\"verified\":true}" }] },
			{ captcha: "solved", detail: "juming-slider" },
			{ completes: [{ body: SENT }] },
		]);
		expect(await requestJumingCodeOnPage(form.page, "support@phishing.support", clock())).toEqual({ code: "1", msg: "发送成功", data: "" });
		expect(form.clicks).toEqual([".jb_fsyzm click"]);
		expect(form.emails).toEqual(["support@phishing.support"]);
	});

	test("a refused slider token ends the wait with Juming's -113, never a second click; a later answer does not replace it", async () => {
		const form = jumingFormPage([
			{ captcha: "solving", detail: "juming-slider" },
			{ captcha: "solved", detail: "juming-slider", completes: [{ body: REFUSED }, { body: SENT }] },
		]);
		expect(await requestJumingCodeOnPage(form.page, "support@phishing.support", clock())).toEqual({ code: -113, msg: "抱歉，验证失败请重新完成滑动验证！" });
		expect(form.clicks).toEqual([".jb_fsyzm click"]);
	});

	test("the solver giving up throws at once, naming its reason", async () => {
		const form = jumingFormPage([{ captcha: "solving", detail: "juming-slider" }, { captcha: "failed", detail: "juming-slider: track rejected" }, { completes: [{ body: SENT }] }]);
		const failed = requestJumingCodeOnPage(form.page, "support@phishing.support", clock());
		await expect(failed).rejects.toThrow(new CaptchaError("Juming's code request: the captcha solver failed (juming-slider: track rejected)", "failed", "juming-slider: track rejected"));
		expect(form.clicks).toEqual([".jb_fsyzm click"]);
	});

	test("a slider the solver never passes ends after 60 s, while the page is left alone", async () => {
		const form = jumingFormPage(Array.from({ length: 200 }, () => ({ captcha: "solving" as const, detail: "juming-slider" })));
		await expect(requestJumingCodeOnPage(form.page, "support@phishing.support", clock())).rejects.toThrow("Juming's code request: not done within 60 s (solving: juming-slider)");
		expect(form.clicks).toEqual([".jb_fsyzm click"]);
	});

	test("an HTTP error or a page without its jQuery or button is no answer Juming gave", async () => {
		const broken = jumingFormPage([{ completes: [{ status: 502, body: "<html>Bad Gateway</html>" }] }]);
		await expect(requestJumingCodeOnPage(broken.page, "support@phishing.support", clock())).rejects.toThrow("Juming /qt/zxts_fayxyz failed with HTTP 502");
		for (const page of [{ jquery: false }, { button: false }]) {
			const form = jumingFormPage([], page);
			await expect(requestJumingCodeOnPage(form.page, "support@phishing.support", clock())).rejects.toThrow(`Juming's form could not request a code: the page has no ${page.jquery === false ? "jQuery" : "code button"}`);
			expect(form.clicks).toEqual([]);
		}
	});
});

describe("Juming's mailed verification code", () => {
	/** Juming's code mail of 2026-12-06, as it arrived. */
	const SUBJECT = "邮箱编号(025),在线投诉验证邮箱验证码";
	const HTML = `<div align="left" style="line-height:50px;margin-left:30px;">尊敬的用户，您好！<br />您的验证码是：<font color="#0000ff">713315</font> [有效期为10分钟]<br />2026-12-06 16:44:00</div><img src="https://www.juming.com/emaildu/MTRjNjhxUU1FMnJHR3prTW1ZakxwNzBFdXpDWnA2V0hBQVp3ZG14Q0FEYUZWM01qL25IdWtKdFk1TzBOdkdCRXJ1bHlJZm1tK3lIdUNjQWdVajJZZTZtYUNuRWgwZmxlblRabVcySlJIOXdabTJEZFBjdi91Q3E3eFNUSXQ0TmVRV1NFeFV5TVhoKzBOdw==.jpg" style="width:1px;height:1px;"><br><br><div style='font-size:12px;text-align:right;'>(系统自动发送邮件,请不要回复)有问题疑问可联系本站客服<br>2026-12-06 16:44:00<br><font color=red>为确保您收到通知不被当作垃圾邮件处理，请把邮箱 <b>email@chaicp.com</b> 添加到您邮箱白名单!</font></div>`;
	const TEXT = "尊敬的用户，您好！\n您的验证码是：713315 [有效期为10分钟]\n2026-12-06 16:44:00\n\n(系统自动发送邮件,请不要回复)有问题疑问可联系本站客服";
	const mail = (from: string, subject = SUBJECT, body = HTML) => mailedCodeFrom(JUMING_PROVIDER.codeMail, { from, subject, body });

	test("the real code mail gives its code, as HTML or text, from Juming's senders", () => {
		expect(mail("email@chaicp.com")).toBe("713315");
		expect(mail("email@chaicp.com", SUBJECT, TEXT)).toBe("713315");
		expect(mail("noreply@juming.com")).toBe("713315");
		// The mailbox number in the subject changes from mail to mail.
		expect(mail("email@chaicp.com", "邮箱编号(117),在线投诉验证邮箱验证码")).toBe("713315");
		// An ASCII colon or none reads the same.
		expect(mail("email@chaicp.com", SUBJECT, "您的验证码是:482913")).toBe("482913");
		expect(mail("email@chaicp.com", SUBJECT, "您的验证码是 482913")).toBe("482913");
	});

	test("no code from a lookalike sender, another Juming mail, the footer's date, or a code of the wrong length", () => {
		expect(mail("email@chaicp.com.evil.example")).toBeUndefined();
		expect(mail("email@notchaicp.com")).toBeUndefined();
		expect(mail("email@chaicp.com", "域名到期提醒")).toBeUndefined();
		expect(mail("email@chaicp.com", SUBJECT, HTML.replace("713315", ""))).toBeUndefined();
		expect(mail("email@chaicp.com", SUBJECT, "您的验证码是：71331")).toBeUndefined();
		expect(mail("email@chaicp.com", SUBJECT, "您的验证码是：7133150")).toBeUndefined();
	});
});

describe("the service's contact phone", () => {
	test("is ABUSE_REPORTER_PHONE in international format, trimmed, or nothing", () => {
		expect(serviceContactPhone({ ABUSE_REPORTER_PHONE: "+4989123456" })).toBe("+4989123456");
		expect(serviceContactPhone({ ABUSE_REPORTER_PHONE: " +1 212-555-0140 " })).toBe("+1 212-555-0140");
		// E.164: at most 15 digits, at least 7.
		expect(serviceContactPhone({ ABUSE_REPORTER_PHONE: "+123456789012345" })).toBe("+123456789012345");
		for (const phone of [undefined, "", "+1234567890123456", "+123456", "+49  89 1234567", "+49 -89 1234567", "49 89 1234567", "+49 89 123456x", "tel:+4989123456"]) {
			expect(serviceContactPhone({ ABUSE_REPORTER_PHONE: phone })).toBeUndefined();
		}
		expect(serviceContactPhone({})).toBeUndefined();
	});
});
