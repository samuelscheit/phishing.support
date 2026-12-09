import { describe, expect, test } from "bun:test";
import { useTemporaryDatabase } from "../../../db/test_helpers";

import type { AbuseArtifact } from "../../schema";
import { mailedCodeFrom } from "../kit/mailed_code";
import { getProviderSubmissionProvider, getProviderSubmissionProviderForMailbox, getProviderSubmissionProviderForRegistrarId, providerReporterMailboxes } from "../submission_registry_default";
import { ProviderSubmissionDuplicateError, ProviderSubmissionNeedsHumanError, ProviderSubmissionNotSentError, ProviderSubmissionRejectedError, ProviderSubmissionRetryLaterError } from "../submission_contracts";
import { lockExpiry } from "../../persistence/locks";
import { GNAME_PROVIDER, gnameReporter } from "./definition";
import { gnameProvider } from "./index";
import { selectProviderEvidenceImageArtifact } from "../kit/evidence";
import { buildGnameSubmissionPayload, GNAME_EVIDENCE_CONTRACT, gnameComplaintKind, gnameDescriptionLength, gnameDomainEntry, makeGnameDescription, storedGnameSubmissionPayload, storedGnameTarget } from "./payload";
import {
	gnameCodeCooldownMs,
	gnameComplaintBody,
	gnameDuplicateOfRejection,
	prepareGnameExternalSubmission as rawPrepareGnameExternalSubmission,
	gnameDraft,
	submitGnameSubmission,
	type GnameDependencies,
	type GnameResponse,
	type GnameSession,
	type GnameUpload,
} from "./submission";
import { sha256Hex } from "../../../util/hash";
import { verifiedPrepare } from "../kit/testing";

// The reporter mailbox's lease lives in `abuse_locks`.
useTemporaryDatabase();

const prepareGnameExternalSubmission = verifiedPrepare(gnameDraft, rawPrepareGnameExternalSubmission);

// A minimal valid PNG: the evidence contract checks the magic bytes and digest.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
function pngArtifact(id: bigint, bytes: Buffer = PNG, name = "website.png"): AbuseArtifact {
	return { id, reportId: 9n, name, kind: "user_evidence_original", mimeType: "image/png", sha256: sha256Hex(bytes), size: bytes.byteLength, blob: bytes, metadata: {}, createdAt: new Date() } as unknown as AbuseArtifact;
}
const artifact = pngArtifact(77n);

const submit = (context: Parameters<typeof submitGnameSubmission>[0], preflight: Parameters<typeof submitGnameSubmission>[1]) =>
	submitGnameSubmission(context, preflight);

/** A mailbox at a mainstream provider, delivering into the service's IMAP account: the only kind GNAME mails its code to. */
const REPORTER_EMAIL = "gname-codes@icloud.example";
const ENVIRONMENT = { GNAME_REPORTER_EMAIL: REPORTER_EMAIL };
const REPORTER = { name: "Phishing Support", email: REPORTER_EMAIL };

/** The registry reads `process.env` itself; set it only around synchronous checks, so nothing else runs meanwhile. */
function withReporterEnvironment<T>(value: string | undefined, check: () => T): T {
	const previous = process.env.GNAME_REPORTER_EMAIL;
	if (value === undefined) delete process.env.GNAME_REPORTER_EMAIL;
	else process.env.GNAME_REPORTER_EMAIL = value;
	try {
		return check();
	} finally {
		if (previous === undefined) delete process.env.GNAME_REPORTER_EMAIL;
		else process.env.GNAME_REPORTER_EMAIL = previous;
	}
}

const SUBMISSION = 377486973465530391n;
const CASE_PAGE = `https://phishing.support/submissions/${SUBMISSION.toString()}`;

function routeContext(options: { allegationCategory?: "phishing" | "malware"; legalBrandUrl?: string | null; observedUrls?: string[]; evidenceArtifacts?: AbuseArtifact[]; version?: string } = {}) {
	return async () => ({
		route: { id: 5n, routeType: "provider_submission", providerRegistryKey: "gname", providerDefinitionVersion: options.version ?? GNAME_PROVIDER.version, providerDefinitionHash: GNAME_PROVIDER.contentHash },
		report: {
			id: 9n,
			submissionId: SUBMISSION,
			allegationCategory: options.allegationCategory ?? "malware",
			legalBrandUrl: options.legalBrandUrl ?? null,
			description: "The page attacks its visitors' devices without any action from them (a drive-by exploit): a frame on it that no visitor can see runs an exploit loader.\nIt sends keychain, wallet data from the device to hxxps://92haoyun[.]icu/coruna-loot.",
		},
		target: { normalizedTarget: "92haoyun.icu", targetType: "domain", observedUrls: options.observedUrls ?? ["https://92haoyun.icu/"] },
		evidenceArtifacts: options.evidenceArtifacts ?? [artifact],
		targets: [],
	}) as never;
}

type Call = { kind: "post"; path: string; data: Record<string, unknown> } | { kind: "upload"; lx: number; fieldName: string; file: GnameUpload } | { kind: "code"; email: string };

function gnameApi(responses: { upload?: () => GnameResponse; code?: () => GnameResponse; post?: (path: string) => GnameResponse }) {
	const calls: Call[] = [];
	let closed = 0;
	const opened: string[] = [];
	const session: GnameSession = {
		post: async (path, data) => {
			calls.push({ kind: "post", path, data });
			if (!responses.post) throw new Error(`unexpected GNAME post ${path}`);
			return responses.post(path);
		},
		upload: async (lx, file, fieldName = "pics") => {
			calls.push({ kind: "upload", lx, fieldName, file });
			if (!responses.upload) throw new Error("unexpected GNAME upload");
			return responses.upload();
		},
		requestCode: async (email) => {
			calls.push({ kind: "code", email });
			if (!responses.code) throw new Error("unexpected GNAME code request");
			return responses.code();
		},
		close: async () => { closed++; },
	};
	return { calls, session, openSession: async (kind: string) => { opened.push(kind); return session; }, closed: () => closed, opened };
}

const UPLOADED = () => ({ code: 1, msg: "", data: { path: "/upload/lyts/20261108/abc.png", uptoken: "next-token" } });
const CODE_SENT = () => ({ code: "1", msg: "An e-mail has been sent to your email address support@phishing.support, please check it.", data: "" });

async function readyPayload(options: Parameters<typeof routeContext>[0] = {}) {
	const prepared = await gnameDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: routeContext(options) });
	if (prepared.outcome !== "ready") throw new Error(`not ready: ${prepared.reason}`);
	return prepared.payload;
}

describe("GNAME abuse complaint form", () => {
	test("with a reporter mailbox configured, GNAME's registrar IDs and RDAP mailbox select its form", () => {
		withReporterEnvironment(REPORTER_EMAIL, () => {
			for (const registrarId of [1923, 3941, 3950, 3980, 4142, 4164, 4312, 4343, 4542]) {
				expect(getProviderSubmissionProviderForRegistrarId(registrarId)?.definition.key).toBe("gname");
			}
			for (const registrarId of [1922, 3940, 3951, 4020, 4143, 4543]) {
				expect(getProviderSubmissionProviderForRegistrarId(registrarId)?.definition.key).not.toBe("gname");
			}
			expect(getProviderSubmissionProviderForMailbox("complaint@gname.com")?.definition.key).toBe("gname");
		});
	});

	test("without one, nothing new is routed to the form (its domains get mail to complaint@gname.com), but a pinned route still finds it", () => {
		for (const unset of [undefined, "", "   "]) {
			withReporterEnvironment(unset, () => {
				for (const registrarId of [1923, 3941, 4542]) expect(getProviderSubmissionProviderForRegistrarId(registrarId)).toBeUndefined();
				expect(getProviderSubmissionProviderForMailbox("complaint@gname.com")).toBeUndefined();
				expect(getProviderSubmissionProvider("gname")?.definition.key).toBe("gname");
			});
		}
		// A misconfigured mailbox is an error, not a silent fallback.
		expect(() => withReporterEnvironment("not a mailbox", () => getProviderSubmissionProviderForRegistrarId(1923))).toThrow("GNAME_REPORTER_EMAIL must be one valid mailbox.");
	});

	test("the reporter alias is a mailbox the listener reads from the shared folders, and GNAME's system senders are its notification senders", () => {
		expect(withReporterEnvironment(REPORTER_EMAIL, () => providerReporterMailboxes())).toContain(REPORTER_EMAIL);
		expect(withReporterEnvironment(" <Gname-Codes@iCloud.Example> ", () => gnameProvider.reporterMailbox?.())).toBe(REPORTER_EMAIL);
		expect(withReporterEnvironment(undefined, () => providerReporterMailboxes())).not.toContain(REPORTER_EMAIL);
		expect(withReporterEnvironment(undefined, () => gnameProvider.reporterMailbox?.())).toBeUndefined();
		// Its codes come from gname@gname.net; its case notices from the same senders or gname.com.
		expect([...gnameProvider.inboundMail!.senderDomains].sort()).toEqual(["gname.com", "gname.net", "gname.vip", "share-dns.net"]);
	});

	test("the reporter mailbox is read from the environment, canonical, and never on the service's own domain, which GNAME sends no code to", () => {
		expect(gnameReporter({})).toBeUndefined();
		expect(gnameReporter({ GNAME_REPORTER_EMAIL: " \t" })).toBeUndefined();
		expect(gnameReporter(ENVIRONMENT)).toEqual(REPORTER);
		expect(gnameReporter({ GNAME_REPORTER_EMAIL: " <Gname-Codes@iCloud.Example> " })).toEqual(REPORTER);
		for (const invalid of ["gname-codes", "a@b@icloud.example", "Name <a@icloud.example>", "a@icloud.example\r\nBcc: x@y.example"]) {
			expect(() => gnameReporter({ GNAME_REPORTER_EMAIL: invalid })).toThrow("must be one valid mailbox");
		}
		for (const own of ["support@phishing.support", "Report@Phishing.Support"]) {
			expect(() => gnameReporter({ GNAME_REPORTER_EMAIL: own })).toThrow("must be at a mainstream mail provider");
		}
		// Only the service's domain itself: a lookalike or a subdomain is another domain.
		expect(gnameReporter({ GNAME_REPORTER_EMAIL: "x@notphishing.support" })?.email).toBe("x@notphishing.support");
	});

	test("a route pinned while the mailbox was configured needs a person once it is gone: no browser opens, no code is requested", async () => {
		const payload = await readyPayload();
		const api = gnameApi({ upload: UPLOADED, code: CODE_SENT });
		let artifactReads = 0;
		const prepare = (environment: Record<string, string | undefined>) => prepareGnameExternalSubmission({ routeId: 5n, payload }, {
			openSession: api.openSession,
			loadRouteContext: routeContext(),
			getArtifact: async () => { artifactReads += 1; return artifact; },
			readCode: async () => "a1b2c3",
			environment,
		});
		const missing = prepare({});
		await expect(missing).rejects.toBeInstanceOf(ProviderSubmissionNeedsHumanError);
		await expect(prepare({})).rejects.toThrow("GNAME mails its verification code only to a mainstream mail provider, and GNAME_REPORTER_EMAIL names none.");
		await expect(prepare({ GNAME_REPORTER_EMAIL: "support@phishing.support" })).rejects.toThrow("must be at a mainstream mail provider");
		// Refused before the screenshot is read or a browser opens.
		expect(artifactReads).toBe(0);
		expect(api.opened).toEqual([]);
		expect(api.calls).toEqual([]);
		// Configured again, the same route files.
		await prepare(ENVIRONMENT);
		expect(artifactReads).toBe(1);
		expect(api.calls.map((call) => call.kind)).toEqual(["upload", "code"]);
	});

	test("a malware report is an 'Other issue' complaint on category 4: screenshot and mailed code before the marker, one lyts_add after it", async () => {
		const payload = await readyPayload();
		expect(storedGnameSubmissionPayload(payload)).toMatchObject({
			target: { domain: "92haoyun.icu", observedUrl: "https://92haoyun.icu/" },
			report: { kind: "malware" },
			evidence: { artifactId: "77", mimeType: "image/png" },
		});
		// The malware type has no "legal brand URL" field.
		expect((payload.report as Record<string, unknown>).legalBrandUrl).toBeUndefined();

		const api = gnameApi({ upload: UPLOADED, code: CODE_SENT, post: () => ({ code: 1, msg: "ok", data: "GN2026110812345" }) });
		const codeRequests: Date[] = [];
		const deps: GnameDependencies = {
			openSession: api.openSession,
			loadRouteContext: routeContext(),
			getArtifact: async () => artifact,
			readCode: async (requestedAt) => { codeRequests.push(requestedAt); return "a1b2c3"; },
			now: () => new Date("2026-11-07T20:30:00Z"),
			environment: ENVIRONMENT,
		};
		const preflight = await prepareGnameExternalSubmission({ routeId: 5n, payload }, deps);
		expect(api.opened).toEqual(["malware"]);
		expect(api.calls.map((call) => call.kind)).toEqual(["upload", "code"]);
		expect(api.calls[0]).toMatchObject({ kind: "upload", lx: 7, file: { mimeType: "image/png", base64: PNG.toString("base64") } });
		// The code goes to the configured mailbox, not the service's own, which GNAME never delivers to.
		expect(api.calls[1]).toEqual({ kind: "code", email: REPORTER_EMAIL });
		expect(codeRequests).toEqual([new Date("2026-11-07T20:30:00Z")]);

		const success = await submit({ routeId: 5n, payload }, preflight);
		const submitted = api.calls[2]!;
		expect(submitted).toMatchObject({ kind: "post", path: "/request/lyts_add" });
		const data = (submitted as { data: Record<string, unknown> }).data;
		expect(data).toEqual({
			lx: 7,
			sm: expect.any(String),
			zmwj: "",
			name: "Phishing Support",
			// GNAME checks the code against the address it was sent to.
			email: REPORTER_EMAIL,
			eyzm: "a1b2c3",
			ymlb: [`92haoyun.icu|${Buffer.from("https://92haoyun.icu/").toString("base64")}`],
			pics: ["/upload/lyts/20261108/abc.png"],
		});
		expect(String(data.sm)).toStartWith("A suspected malware distribution domain report is being submitted to GNAME for 92haoyun.icu.");
		expect(String(data.sm).length).toBeLessThanOrEqual(1_000);
		await preflight.dispose?.();
		expect(api.closed()).toBe(1);
		expect(success).toEqual({
			confirmationId: "GN2026110812345",
			confirmationText: "GNAME accepted the complaint (case GN2026110812345).",
			finalUrl: "https://www.gname.com/abuse/category/4",
			submittedTargets: ["92haoyun.icu"],
		});
	});

	test("a phishing report is 'Set up phishing and fraud site' on category 2 and names the imitated brand, or the case page when none is known", async () => {
		const withBrand = await readyPayload({ allegationCategory: "phishing", legalBrandUrl: "https://www.okx.com/" });
		expect(gnameComplaintBody(storedGnameSubmissionPayload(withBrand)!, "x", ["/p.png"], REPORTER)).toMatchObject({ lx: 8, wzdz: "https://www.okx.com/", email: REPORTER_EMAIL });
		const withoutBrand = await readyPayload({ allegationCategory: "phishing" });
		expect(gnameComplaintBody(storedGnameSubmissionPayload(withoutBrand)!, "x", ["/p.png"], REPORTER)).toMatchObject({ lx: 8, wzdz: CASE_PAGE });

		const api = gnameApi({ upload: UPLOADED, code: CODE_SENT });
		await prepareGnameExternalSubmission({ routeId: 5n, payload: withBrand }, { openSession: api.openSession, loadRouteContext: routeContext({ allegationCategory: "phishing", legalBrandUrl: "https://www.okx.com/" }), getArtifact: async () => artifact, readCode: async () => "1234", environment: ENVIRONMENT });
		expect(api.opened).toEqual(["phishing"]);
		expect(api.calls[0]).toMatchObject({ kind: "upload", lx: 8 });
	});

	test("the domain entry carries its URL base64-encoded after a bar, as the form joins it", () => {
		expect(gnameDomainEntry({ host: "92haoyun.icu", domain: "92haoyun.icu", observedUrl: "https://92haoyun.icu/gooll/gooll.html?x=1&y=ü" }))
			.toBe(`92haoyun.icu|${Buffer.from("https://92haoyun.icu/gooll/gooll.html?x=1&y=ü", "utf8").toString("base64")}`);
		// A subdomain's entry names the domain GNAME holds, and the host's URL.
		expect(gnameDomainEntry({ host: "m.92haoyun.icu", domain: "92haoyun.icu", observedUrl: "https://m.92haoyun.icu/" }))
			.toBe(`92haoyun.icu|${Buffer.from("https://m.92haoyun.icu/", "utf8").toString("base64")}`);
	});

	test("nothing is drafted without an observed URL, a screenshot under 2 MB, or the definition the route was pinned to", async () => {
		const prepare = (options: Parameters<typeof routeContext>[0]) => gnameDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: routeContext(options) });
		expect(await prepare({ observedUrls: [] })).toEqual({ outcome: "insufficient_evidence", reason: "gname_requires_an_observed_url" });
		expect(await prepare({ evidenceArtifacts: [] })).toEqual({ outcome: "insufficient_evidence", reason: "gname_requires_a_screenshot" });
		const oversized = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]);
		expect(await prepare({ evidenceArtifacts: [pngArtifact(78n, oversized)] })).toEqual({ outcome: "insufficient_evidence", reason: "gname_requires_a_screenshot" });
		expect(await prepare({ version: "2026-08-13.3" })).toEqual({ outcome: "insufficient_evidence", reason: "gname_provider_definition_pin_mismatch" });
		// The first screenshot that fits is the one sent.
		expect(selectProviderEvidenceImageArtifact([pngArtifact(78n, oversized), pngArtifact(79n)], GNAME_EVIDENCE_CONTRACT)?.artifactId).toBe("79");
	});

	test("GNAME's named refusals are known rejections; its per-domain refusals are spelled out", async () => {
		const payload = await readyPayload();
		const reject = async (response: GnameResponse) => {
			const api = gnameApi({ post: () => response });
			return submit({ routeId: 5n, payload }, { state: { session: api.session, code: "a1b2c3", pics: ["/p.png"], reporter: REPORTER } });
		};
		await expect(reject({ code: -1, msg: "Sorry,The description cannot exceed 1000 characters" })).rejects.toThrow(new ProviderSubmissionRejectedError("GNAME rejected the report: Sorry,The description cannot exceed 1000 characters (code -1)"));
		// A refused code filed nothing and a fresh one may pass: the run retries, never a rejection.
		for (const msg of ["Sorry,The verification code is incorrect", "Email code has expired", "邮箱验证码错误"]) {
			const refused = await reject({ code: -1, msg }).catch((caught: unknown) => caught);
			expect(refused).toBeInstanceOf(ProviderSubmissionNotSentError);
			expect((refused as Error).message).toBe(`GNAME refused its mailed code, so it filed nothing: ${msg} (code -1)`);
		}
		await expect(reject({ code: -2, msg: "", data: [{ ym: "92haoyun.icu", msg: "The domain is not registered with GNAME" }] }))
			.rejects.toThrow("GNAME rejected the report: no message (code -2) (92haoyun.icu: The domain is not registered with GNAME)");
		await expect(reject({ code: -2, msg: "x", data: [{ ym: "92haoyun.icu", msg: "y" }] })).rejects.toBeInstanceOf(ProviderSubmissionRejectedError);

		// An accepted complaint without a case number is still accepted.
		const api = gnameApi({ post: () => ({ code: "1", msg: "ok" }) });
		expect(await submit({ routeId: 5n, payload }, { state: { session: api.session, code: "a1b2c3", pics: ["/p.png"], reporter: REPORTER } }))
			.toMatchObject({ confirmationText: "GNAME accepted the complaint." });
		expect((await submit({ routeId: 5n, payload }, { state: { session: api.session, code: "a1b2c3", pics: ["/p.png"], reporter: REPORTER } })).confirmationId).toBeUndefined();
	});

	test("submit never runs without the preflight's session, code, uploaded screenshot, and the mailbox the code went to", async () => {
		const payload = await readyPayload();
		const api = gnameApi({ post: () => ({ code: 1, data: "GN1" }) });
		for (const state of [
			{ code: "a1", pics: ["/p.png"], reporter: REPORTER },
			{ session: api.session, code: "", pics: ["/p.png"], reporter: REPORTER },
			{ session: api.session, code: "a1", pics: [], reporter: REPORTER },
			{ session: api.session, code: "a1", pics: ["/p.png"] },
			{ session: api.session, code: "a1", pics: ["/p.png"], reporter: { name: "Phishing Support", email: "" } },
		]) {
			await expect(submit({ routeId: 5n, payload }, { state })).rejects.toThrow("prepared verification code");
		}
		expect(api.calls).toEqual([]);
		await expect(submit({ routeId: 5n, payload: { ...payload, adapter: "eranet_phishing_report_v1" } }, { state: { session: api.session, code: "a1", pics: ["/p.png"], reporter: REPORTER } }))
			.rejects.toThrow("malformed");
	});

	test("every preflight failure happens before the marker and closes its browser: a refused upload, a code GNAME will not send, a code that never arrives, a changed screenshot", async () => {
		const payload = await readyPayload();
		const run = async (api: ReturnType<typeof gnameApi>, overrides: Partial<GnameDependencies> = {}) => prepareGnameExternalSubmission({ routeId: 5n, payload }, {
			openSession: api.openSession,
			loadRouteContext: routeContext(),
			getArtifact: async () => artifact,
			readCode: async () => "a1b2c3",
			environment: ENVIRONMENT,
			...overrides,
		});

		const refusedUpload = gnameApi({ upload: () => ({ code: -1, msg: "The file is too large" }) });
		await expect(run(refusedUpload)).rejects.toThrow("GNAME screenshot upload failed: The file is too large (code -1)");
		expect(refusedUpload.closed()).toBe(1);

		const noPath = gnameApi({ upload: () => ({ code: 1, data: {} }) });
		await expect(run(noPath)).rejects.toThrow("GNAME screenshot upload failed");

		const noCode = gnameApi({ upload: UPLOADED, code: () => ({ code: -105001, msg: "Request parameter error", data: { verify: { style: "slider", lx: "lyts" } } }) });
		await expect(run(noCode)).rejects.toThrow("GNAME did not send its verification code: Request parameter error (code -105001)");
		expect(noCode.closed()).toBe(1);

		const silent = gnameApi({ upload: UPLOADED, code: CODE_SENT });
		await expect(run(silent, { readCode: async () => { throw new Error("GNAME's verification code did not arrive in time."); } })).rejects.toThrow("did not arrive in time");
		expect(silent.closed()).toBe(1);
		expect(silent.calls.some((call) => call.kind === "post")).toBe(false);

		const changed = gnameApi({ upload: UPLOADED, code: CODE_SENT });
		await expect(run(changed, { getArtifact: async () => pngArtifact(77n, Buffer.concat([PNG, Buffer.from([2])])) })).rejects.toThrow("no longer matches");
		// The artifact is checked before a browser opens.
		expect(changed.opened).toEqual([]);
	});

	test("a stored draft from another definition, kind, or with a brand field the type lacks is refused", async () => {
		const payload = await readyPayload();
		expect(storedGnameSubmissionPayload(payload)).toBeDefined();
		expect(storedGnameSubmissionPayload({ ...payload, definition: { version: "2026-08-13.3", contentHash: "x" } })).toBeUndefined();
		const report = payload.report as Record<string, unknown>;
		expect(storedGnameSubmissionPayload({ ...payload, report: { ...report, kind: "spam" } })).toBeUndefined();
		expect(storedGnameSubmissionPayload({ ...payload, report: { ...report, legalBrandUrl: "https://brand.example/" } })).toBeUndefined();
		expect(storedGnameSubmissionPayload({ ...payload, report: { ...report, description: "x".repeat(1_001) } })).toBeUndefined();
		expect(storedGnameSubmissionPayload({ ...payload, evidence: undefined })).toBeUndefined();
		const phishing = await readyPayload({ allegationCategory: "phishing", legalBrandUrl: "https://www.okx.com/" });
		const { legalBrandUrl: _dropped, ...withoutBrand } = phishing.report as Record<string, unknown>;
		expect(storedGnameSubmissionPayload({ ...phishing, report: withoutBrand })).toBeUndefined();
		expect(buildGnameSubmissionPayload({ target: "92haoyun.icu", observedUrl: "https://other.example/", description: "x".repeat(40), allegationCategory: "phishing", legalBrandUrl: CASE_PAGE, evidence: storedGnameSubmissionPayload(payload)!.evidence })).toBeUndefined();
	});

	test("every allegation other than malware files as phishing", () => {
		expect(gnameComplaintKind("malware")).toBe("malware");
		for (const category of ["phishing", "fraud", undefined]) expect(gnameComplaintKind(category)).toBe("phishing");
	});

	test("the preview is the complaint text GNAME receives", () => {
		const preview = gnameProvider.buildReportPreview!({ target: "92haoyun.icu", observedUrls: ["https://92haoyun.icu/"], description: "The page runs an exploit loader in a hidden frame.", allegationCategory: "malware" });
		expect(preview).toStartWith("A suspected malware distribution domain report is being submitted to GNAME for 92haoyun.icu.");
	});

	test("GNAME's case notifications are tied to their route by case number", () => {
		const ids = gnameProvider.inboundMail!.confirmationIds!;
		expect(ids("Your complaint has been submitted successfully! Case No.: GN2026110812345. The system will …")).toEqual(["GN2026110812345"]);
		expect(ids("Case number: 20261108-0001 and again Case No. 20261108-0001")).toEqual(["20261108-0001"]);
		expect(ids("Your case is being processed.")).toEqual([]);
	});
});

describe("mailed verification codes", () => {
	const spec = { ...GNAME_PROVIDER.codeMail, provider: "Test", senderDomains: ["gname.com"], subjectPattern: "verification", codePattern: "code is:?\\s*(\\d{6})\\b" };

	test("only the provider's domain or a subdomain of it sends the code, never a lookalike", () => {
		const mail = (from: string) => mailedCodeFrom(spec, { from, subject: "Email verification", body: "Your code is: 482913" });
		expect(mail("noreply@gname.com")).toBe("482913");
		expect(mail("noreply@mail.gname.com")).toBe("482913");
		expect(mail("NoReply@GNAME.COM")).toBe("482913");
		expect(mail("noreply@evilgname.com")).toBeUndefined();
		expect(mail("noreply@gname.com.evil.example")).toBeUndefined();
		expect(mail("")).toBeUndefined();
	});

	/** GNAME's code mail of 2026-11-07, as it arrived (gname@gname.net through Aliyun DirectMail). */
	const GNAME_SUBJECT = "GNAME: Verify your email address";
	const GNAME_BODY = `<div style='padding:4px 12px 6px 12px;font-family: sans-serif,Verdana, Geneva;'> <div style='height:30px;line-height:30px;font-size:20px;font-weight: bold;color: #003BFC;border-bottom: 2px solid #3AA0EB;padding-bottom:4px;'> GNAME</div> <div style='padding:14px;font-size:14px;min-height:100px;'><div align="left" style="line-height:30px;margin-left:30px;"> Hello,<br/><br/> Here's your verification code: <strong>752253</strong><br/> This code is valid for 10 minutes. Please complete verification soon.<br/> If you didn't request this code, you can safely ignore this email.<br/> <br/> Sincerely,<br/> GNAME Team<br/> </div></div> <div style='color:#d1d1d1;font-size:12px;margin-top:26px;text-align: right;'> Replies sent to this email cannot be answered. For more information,you can contact us.<br/> 请不要回复本邮件. 有任何问题请联系我们.<br/> <span style='color:#157ECB;text-decoration:none;'>www.gname.com</span>&nbsp;&nbsp;&nbsp;2026-11-08 05:39:03+08:00 </div> </div>`;

	test("GNAME's real code mail gives its code, from any sender its help page names", () => {
		const mail = (from: string, subject = GNAME_SUBJECT, body = GNAME_BODY) => mailedCodeFrom(GNAME_PROVIDER.codeMail, { from, subject, body });
		for (const from of ["gname@gname.net", "gname@gname.vip", "noreply@share-dns.net"]) expect(mail(from)).toBe("752253");
		// The plain-text part reads the same.
		expect(mail("gname@gname.net", GNAME_SUBJECT, "Hello, Here's your verification code: 752253 This code is valid for 10 minutes.")).toBe("752253");
		// The date in the footer is no code; a lookalike sender or another mail is no source.
		expect(mail("gname@gname.net", GNAME_SUBJECT, GNAME_BODY.replace("752253", ""))).toBeUndefined();
		expect(mail("noreply@share-dns.network")).toBeUndefined();
		expect(mail("gname@gname.net", "GNAME: Domain renewal notice")).toBeUndefined();
	});

	test("the code is read from HTML with entities and line breaks, and needs the subject", () => {
		expect(mailedCodeFrom(spec, { from: "a@gname.com", subject: "Verification code", body: "<td>Your code is:</td>&nbsp;<td>\n<b>482913</b></td>" })).toBe("482913");
		expect(mailedCodeFrom(spec, { from: "a@gname.com", subject: "Newsletter", body: "Your code is: 482913" })).toBeUndefined();
		expect(mailedCodeFrom(spec, { from: "a@gname.com", subject: "Verification", body: "Your code is: 4829" })).toBeUndefined();
	});
});

/** GNAME's answers to a code request in production, 2026-11-19 and 2026-12-06. */
const COOLDOWN = (seconds: number) => ({ code: -1, msg: `Email has been sent, please click send after ${seconds} seconds`, data: "" });
const TOO_FREQUENT = () => ({ code: "-1", msg: "The request operation is too frequent. Please try again later", data: "" });
const MAILBOX_KEY = `mailed-code:GNAME:${REPORTER_EMAIL}`;

describe("one GNAME submission at a time holds the reporter mailbox, and GNAME's cooldown is waited out", () => {
	/** A code request answered by each of `answers` in turn. */
	function sequenced(...answers: (() => GnameResponse)[]) {
		let index = 0;
		return gnameApi({ upload: UPLOADED, code: () => answers[Math.min(index++, answers.length - 1)]!() });
	}

	async function preparing(api: ReturnType<typeof gnameApi>, context: { routeId: bigint; runId?: bigint }, overrides: Partial<GnameDependencies> = {}) {
		const payload = await readyPayload();
		return prepareGnameExternalSubmission({ ...context, payload }, {
			openSession: api.openSession,
			loadRouteContext: routeContext(),
			getArtifact: async () => artifact,
			readCode: async () => "a1b2c3",
			sleep: async () => undefined,
			environment: ENVIRONMENT,
			...overrides,
		});
	}

	test("GNAME's cooldown answers are recognised, with the wait they name and a margin; any other refusal is not one", () => {
		expect(gnameCodeCooldownMs(COOLDOWN(57))).toBe(59_000);
		expect(gnameCodeCooldownMs(COOLDOWN(3))).toBe(5_000);
		expect(gnameCodeCooldownMs({ code: -1, msg: "Email has been sent, please click send after 1 second" })).toBe(3_000);
		expect(gnameCodeCooldownMs(TOO_FREQUENT())).toBeNull();
		for (const other of [{ code: -105001, msg: "Request parameter error" }, { code: -1, msg: "Email format error" }, { code: -1 }, CODE_SENT(), { code: 1, msg: "Email has been sent, please click send after 3 seconds" }]) {
			expect(gnameCodeCooldownMs(other)).toBeUndefined();
		}
	});

	test("a cooldown is waited out in the session and the code requested again; the code is read from the request GNAME accepted", async () => {
		const api = sequenced(() => COOLDOWN(15), () => COOLDOWN(3), CODE_SENT);
		const waits: number[] = [];
		const clock = [new Date("2026-12-06T18:00:00Z"), new Date("2026-12-06T18:00:17Z"), new Date("2026-12-06T18:00:23Z")];
		const codeRequests: Date[] = [];
		const preflight = await preparing(api, { routeId: 5n, runId: 1n }, {
			sleep: async (ms) => { waits.push(ms); },
			now: () => clock.shift()!,
			readCode: async (requestedAt) => { codeRequests.push(requestedAt); return "a1b2c3"; },
		});
		expect(waits).toEqual([17_000, 5_000]);
		expect(api.calls.map((call) => call.kind)).toEqual(["upload", "code", "code", "code"]);
		// Codes mailed for the refused requests (an earlier holder's) are never read as this one's.
		expect(codeRequests).toEqual([new Date("2026-12-06T18:00:23Z")]);
		expect(preflight.state).toMatchObject({ code: "a1b2c3", pics: ["/upload/lyts/20261108/abc.png"] });
		await preflight.dispose?.();
	});

	test("a cooldown that outlasts the requests, or 'too frequent' with no time named, waits in the queue: no attempt spent, browser closed, mailbox freed", async () => {
		const stubborn = sequenced(() => COOLDOWN(30));
		const waits: number[] = [];
		const error = await preparing(stubborn, { routeId: 5n, runId: 1n }, { sleep: async (ms) => { waits.push(ms); } }).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect(error).toMatchObject({ retryAfterMs: 32_000, message: "GNAME did not send its verification code yet: Email has been sent, please click send after 30 seconds (code -1)" });
		expect(waits).toEqual([32_000, 32_000]);
		expect(stubborn.calls.filter((call) => call.kind === "code")).toHaveLength(3);
		expect(stubborn.closed()).toBe(1);
		expect(await lockExpiry(MAILBOX_KEY)).toBeUndefined();

		const frequent = sequenced(TOO_FREQUENT);
		const refused = await preparing(frequent, { routeId: 5n, runId: 1n }).catch((caught: unknown) => caught);
		expect(refused).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect(refused).toMatchObject({ retryAfterMs: 10 * 60_000 });
		expect(frequent.calls.filter((call) => call.kind === "code")).toHaveLength(1);
		expect(frequent.closed()).toBe(1);

		// A wait longer than a browser should idle is not waited in it.
		const long = sequenced(() => COOLDOWN(600));
		await expect(preparing(long, { routeId: 5n, runId: 1n })).rejects.toMatchObject({ retryAfterMs: 602_000 });
		expect(long.calls.filter((call) => call.kind === "code")).toHaveLength(1);
		expect(await lockExpiry(MAILBOX_KEY)).toBeUndefined();
	});

	test("an abort during the wait ends the preflight without another request", async () => {
		const api = sequenced(() => COOLDOWN(15), CODE_SENT);
		const controller = new AbortController();
		const payload = await readyPayload();
		const attempt = prepareGnameExternalSubmission({ routeId: 5n, runId: 1n, payload, signal: controller.signal }, {
			openSession: api.openSession,
			loadRouteContext: routeContext(),
			getArtifact: async () => artifact,
			readCode: async () => "a1b2c3",
			sleep: async () => { controller.abort(new Error("worker stopping")); },
			environment: ENVIRONMENT,
		});
		await expect(attempt).rejects.toThrow("worker stopping");
		expect(api.calls.filter((call) => call.kind === "code")).toHaveLength(1);
		expect(api.closed()).toBe(1);
		expect(await lockExpiry(MAILBOX_KEY)).toBeUndefined();
	});

	test("while one submission holds the mailbox, another waits in the queue before it opens a browser, until the first has filed", async () => {
		const first = sequenced(CODE_SENT);
		const held = await preparing(first, { routeId: 5n, runId: 1n });
		const expiry = await lockExpiry(MAILBOX_KEY);
		// Held past the external job's 10-minute deadline, never forever.
		expect(expiry!.getTime() - Date.now()).toBeGreaterThan(14 * 60_000);
		expect(expiry!.getTime() - Date.now()).toBeLessThanOrEqual(15 * 60_000);

		const second = sequenced(CODE_SENT);
		const waiting = await preparing(second, { routeId: 6n, runId: 2n }).catch((caught: unknown) => caught);
		expect(waiting).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect(waiting).toMatchObject({ retryAfterMs: 60_000, message: `Another submission holds GNAME's code mailbox ${REPORTER_EMAIL}; this one waits for it.` });
		expect(second.opened).toEqual([]);
		expect(second.calls).toEqual([]);

		// Another reporter mailbox is another resource.
		const elsewhere = sequenced(CODE_SENT);
		const other = await preparing(elsewhere, { routeId: 7n, runId: 3n }, { environment: { GNAME_REPORTER_EMAIL: "other-codes@icloud.example" } });
		expect(elsewhere.calls.map((call) => call.kind)).toEqual(["upload", "code"]);
		await other.dispose?.();

		// The holder's own retry (its run resumed) holds it again.
		const resumed = await preparing(sequenced(CODE_SENT), { routeId: 5n, runId: 1n });
		await resumed.dispose?.();
		expect(first.closed()).toBe(0);

		// Disposed after its request, the first frees it, and the second files.
		await held.dispose?.();
		expect(first.closed()).toBe(1);
		const next = await preparing(second, { routeId: 6n, runId: 2n });
		expect(second.calls.map((call) => call.kind)).toEqual(["upload", "code"]);
		await next.dispose?.();
		expect(await lockExpiry(MAILBOX_KEY)).toBeUndefined();
	});

	test("a preflight that fails frees the mailbox at once; a run without an id holds it as its route", async () => {
		const refused = gnameApi({ upload: () => ({ code: -1, msg: "The file is too large" }) });
		await expect(preparing(refused, { routeId: 5n, runId: 1n })).rejects.toThrow("GNAME screenshot upload failed");
		expect(await lockExpiry(MAILBOX_KEY)).toBeUndefined();
		const lost = sequenced(CODE_SENT);
		await expect(preparing(lost, { routeId: 5n, runId: 1n }, { readCode: async () => { throw new Error("GNAME's verification code did not arrive in time."); } })).rejects.toThrow("did not arrive in time");
		expect(await lockExpiry(MAILBOX_KEY)).toBeUndefined();

		const held = await preparing(sequenced(CODE_SENT), { routeId: 5n });
		await expect(preparing(sequenced(CODE_SENT), { routeId: 6n })).rejects.toBeInstanceOf(ProviderSubmissionRetryLaterError);
		await (await preparing(sequenced(CODE_SENT), { routeId: 5n })).dispose?.();
		expect(await lockExpiry(MAILBOX_KEY)).toBeUndefined();
		await held.dispose?.();
	});
});

/** GNAME's answer of 2026-12-06 to the second complaint for 92haoyun.icu (routes 387901751530885135 and 387901751577022484). */
const UNDER_REVIEW = "The complaint domain name is under review, please do not submit it again";
const UNDER_REVIEW_REJECTION = `GNAME rejected the report: Sorry,The domain name complained is incorrect (code -2) (92haoyun.icu: ${UNDER_REVIEW})`;

describe("GNAME's 'under review' answer is a duplicate: the domain is reported", () => {
	async function answered(response: GnameResponse) {
		const payload = await readyPayload();
		const api = gnameApi({ post: () => response });
		return submit({ routeId: 5n, payload }, { state: { session: api.session, code: "a1b2c3", pics: ["/p.png"], reporter: REPORTER } }).catch((caught: unknown) => caught);
	}

	test("the production answer settles as a duplicate of the domain, with GNAME's own receipt when no earlier run of ours names it", async () => {
		const duplicate = await answered({ code: -2, msg: "Sorry,The domain name complained is incorrect", data: [{ ym: "92haoyun.icu", msg: UNDER_REVIEW }] });
		expect(duplicate).toBeInstanceOf(ProviderSubmissionDuplicateError);
		expect(duplicate).toMatchObject({
			urls: ["92haoyun.icu"],
			receipt: { confirmationText: "GNAME already has a complaint under review for 92haoyun.icu.", submittedTargets: ["92haoyun.icu"] },
		});
		// GNAME's code may come as a string; the domain as GNAME capitalises it.
		expect(await answered({ code: "-2", msg: "x", data: [{ ym: "92HAOYUN.icu", msg: UNDER_REVIEW }] })).toBeInstanceOf(ProviderSubmissionDuplicateError);
	});

	test("any other refusal, another domain under review, or a mixed answer stays a rejection", async () => {
		for (const response of [
			{ code: -2, msg: "Sorry,The domain name complained is incorrect", data: [{ ym: "92haoyun.icu", msg: "The domain is not registered with GNAME" }] },
			{ code: -2, msg: "x", data: [{ ym: "other.icu", msg: UNDER_REVIEW }] },
			{ code: -2, msg: "x", data: [{ ym: "92haoyun.icu", msg: UNDER_REVIEW }, { ym: "92haoyun.icu", msg: "Domain format error" }] },
			{ code: -2, msg: "x", data: [] },
			{ code: -1, msg: UNDER_REVIEW, data: [{ ym: "92haoyun.icu", msg: UNDER_REVIEW }] },
			{ code: -2, msg: "x", data: [{ ym: "92haoyun.icu", msg: "The complaint domain name is under review" }] },
		]) {
			expect(await answered(response)).toBeInstanceOf(ProviderSubmissionRejectedError);
		}
	});

	test("a run rejected with that answer before it was recognised is read back as the same duplicate; nothing else is", () => {
		const target = { host: "92haoyun.icu", domain: "92haoyun.icu" };
		expect(gnameDuplicateOfRejection(UNDER_REVIEW_REJECTION, target)).toMatchObject({ urls: ["92haoyun.icu"], receipt: { submittedTargets: ["92haoyun.icu"] } });
		expect(gnameDuplicateOfRejection(UNDER_REVIEW_REJECTION, { host: "m.92haoyun.icu", domain: "92haoyun.icu" })).toMatchObject({ receipt: { submittedTargets: ["m.92haoyun.icu"] } });
		for (const reason of [
			"GNAME rejected the report: Sorry,The description cannot exceed 1000 characters (code -1)",
			UNDER_REVIEW_REJECTION.replace("(code -2)", "(code -1)"),
			`${UNDER_REVIEW_REJECTION} trailing`,
			`GNAME rejected the report: Sorry,The domain name complained is incorrect (code -2) (92haoyun.icu: ${UNDER_REVIEW}; 92haoyun.icu: Domain format error)`,
			`GNAME did not send its verification code: ${UNDER_REVIEW} (code -2) (92haoyun.icu: ${UNDER_REVIEW})`,
		]) {
			expect(gnameDuplicateOfRejection(reason, target)).toBeUndefined();
		}
		expect(gnameDuplicateOfRejection(UNDER_REVIEW_REJECTION, { host: "jdaram.com", domain: "jdaram.com" })).toBeUndefined();
	});

	test("a stored draft names its domain under any pin, so a duplicate adopts an earlier run's case across definitions", async () => {
		const payload = await readyPayload();
		const earlierPin = { ...payload, definition: { version: "2026-12-06.1", contentHash: "6b5654a6f787359c5f2608d16663c4f7a3483f9fda60fada263340b0d7ef251f" } };
		expect(storedGnameSubmissionPayload(earlierPin)).toBeUndefined();
		expect(storedGnameTarget(earlierPin)).toEqual({ host: "92haoyun.icu", domain: "92haoyun.icu", observedUrl: "https://92haoyun.icu/" });
		expect(gnameProvider.reportedUrls!(earlierPin)).toEqual(["92haoyun.icu"]);
		expect(gnameProvider.reportedUrls!({ ...earlierPin, adapter: "eranet_phishing_report_v1" })).toEqual([]);
		expect(gnameProvider.reportedUrls!({ ...earlierPin, target: { host: "m.92haoyun.icu", domain: "m.92haoyun.icu", observedUrl: "https://m.92haoyun.icu/" } })).toEqual([]);
	});
});

/** The `sm` of the routes GNAME refused as over 1000 characters on 2026-12-06, and of the one it filed. */
const REFUSED_996 = "A suspected malware distribution domain report is being submitted to GNAME for 92haoyun.icu. This host serves malware: the page https://hftnak.icu/ runs an exploit loader in a frame no visitor can see (https://hftnak.icu/gooll/gooll.html), and that loader downloads this file from https://92haoyun.icu/pe_main.js as the next stage of its attack, without any action from the visitor. Downloaded at 2026-11-19T14:15:09.400Z with the User-Agent of the client that runs it: 782325 bytes, SHA-256 14aed1e0db772b13930d48e8bf53f1606b5cc5152abddcbc78971a20b42115e2, served as application/javascript. The host may serve the file only to that client. To see it, request the URL with the User-Agent \"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36\", for example: curl -A \"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Please investigate the captured evidence and suspend the domain under your registrar abuse policy.";
const REFUSED_997 = "A suspected malware distribution domain report is being submitted to GNAME for jdaram.com. The page attacks its visitors' devices without any action from them (a drive-by exploit): a frame on it that no visitor can see runs an exploit loader, and what the visitor sees is only a decoy. It was captured with the browser of the person who reported it, User-Agent \"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36\"; such pages show their content only to the platforms they target, so open it with that User-Agent to see what we saw. The hidden frame is https://jdaram.com/gooll/gooll.html (hidden by 0×0 size; its document is 11617 bytes, SHA-256 6934047abca5a1e0f789771df70e16fe18c5dcb88750cc6f37fae04e0552b152). Its code reads the visitor's operating system version from the browser (iPhone OS, CPU OS, Mac OS X) to choose what to Please investigate the captured evidence and suspend the domain under your registrar abuse policy.";
const FILED_975 = "A suspected malware distribution domain report is being submitted to GNAME for 92haoyun.icu. The page attacks its visitors' devices without any action from them (a drive-by exploit): a frame on it that no visitor can see runs an exploit loader, and what the visitor sees is only a decoy. The page turns desktop visitors away to a phone; it was captured as Safari on an iPhone (iOS 18.6.2). Visitors reach the page through the site's own earlier pages: opening https://92haoyun.icu/ on a phone (Safari on an iPhone (iOS 18.6.2)), since it turns desktop visitors away. The hidden frame is hxxps://92haoyun[.]icu/gooll/gooll.html (hidden by 0×0 size; its document is 11631 bytes, SHA-256 c3c10a3170d652615c4a3b484181270277bae6b9724eae9955e4eadf3f939d22). Its code reads the visitor's operating system version from the browser (iPhone OS, CPU OS, Mac OS X) to choose what to load. Please investigate the captured evidence and suspend the domain under your registrar abuse policy.";

describe("the description fits 1000 as GNAME counts it", () => {
	test("GNAME counts the text HTML-escaped: the production texts it refused are over 1000, the one it filed is not", () => {
		expect([REFUSED_996.length, REFUSED_997.length, FILED_975.length]).toEqual([996, 997, 975]);
		expect(gnameDescriptionLength(REFUSED_996)).toBe(1011);
		expect(gnameDescriptionLength(REFUSED_997)).toBe(1018);
		expect(gnameDescriptionLength(FILED_975)).toBe(991);
		expect(gnameDescriptionLength("a&b<c>d\"e'f")).toBe("a&amp;b&lt;c&gt;d&quot;e&#039;f".length);
		// Counted in bytes: never under what GNAME counts.
		expect(gnameDescriptionLength("ü×")).toBe(4);
	});

	const quoted = (count: number) => Array.from({ length: count }, (_, index) => `Sentence ${index} quotes the loader's "stage ${index}" & <script> it fetched from https://92haoyun.icu/pe_main.js?a=1&b=2.`).join("\n");

	test("a description full of quotes, ampersands and brackets is cut by whole parts until GNAME's count fits, keeping the lead, the evidence first and the request", async () => {
		for (const sentences of [1, 8, 12, 20, 60]) {
			for (const allegationCategory of ["malware", "phishing"] as const) {
				const description = makeGnameDescription({ target: "92haoyun.icu", observedUrl: "https://92haoyun.icu/", description: quoted(sentences), allegationCategory, legalBrandUrl: "https://www.okx.com/" })!;
				expect(gnameDescriptionLength(description)).toBeLessThanOrEqual(1_000);
				expect(description).toStartWith(`A suspected ${allegationCategory === "malware" ? "malware distribution" : "phishing"}`);
				expect(description).toContain("Please investigate");
				if (allegationCategory === "malware") expect(description).toContain("Sentence 0 quotes the loader's");
			}
		}
		// What already fits is unchanged.
		const plain = { target: "92haoyun.icu", observedUrl: "https://92haoyun.icu/", description: "The page runs an exploit loader in a hidden frame.", allegationCategory: "malware" };
		expect(makeGnameDescription(plain)).toBe(gnameProvider.buildReportPreview!({ ...plain, observedUrls: [plain.observedUrl] })!);
	});

	test("the stored draft holds only a description within GNAME's count; the draft of the route GNAME refused is rebuilt to fit", async () => {
		const payload = await readyPayload();
		const over = { ...payload, report: { ...(payload.report as Record<string, unknown>), description: REFUSED_996 } };
		expect(storedGnameSubmissionPayload(over)).toBeUndefined();
		expect(storedGnameSubmissionPayload({ ...payload, report: { ...(payload.report as Record<string, unknown>), description: FILED_975 } })).toBeDefined();
		const rebuilt = makeGnameDescription({ target: "92haoyun.icu", observedUrl: "https://92haoyun.icu/pe_main.js", description: REFUSED_996.replace(/^A suspected[^.]*\.\s*/, "").replace(/ Please investigate.*$/, ""), allegationCategory: "malware", caseUrl: CASE_PAGE })!;
		expect(gnameDescriptionLength(rebuilt)).toBeLessThanOrEqual(1_000);
		expect(rebuilt).toContain("SHA-256 14aed1e0db772b13930d48e8bf53f1606b5cc5152abddcbc78971a20b42115e2");
		expect(rebuilt).toContain(CASE_PAGE);
	});

	test("initial malware submission uploads extra screenshots, visual evidence card PNGs into `pics`, and a full dossier PDF into `files.zmwj`", async () => {
		const secondPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 2)]);
		const hiddenFrameJson = Buffer.from(JSON.stringify({
			url: "https://92haoyun.icu/gooll/gooll.html",
			hiddenBy: "0×0 size",
			sha256: "b".repeat(64),
			size: 12000,
			signals: { platformGate: ["iPhone OS"], runsFetchedCode: true, stageUrls: ["https://i.982240.com/bc_v2.js"], dataUploads: [] },
			source: "eval(stage);",
		}));
		const jsonArtifact = { id: 80n, reportId: 9n, name: "hidden-frame-bbbbbbbbbbbbbbbb.json", kind: "user_evidence_original", mimeType: "application/json", sha256: sha256Hex(hiddenFrameJson), size: hiddenFrameJson.byteLength, blob: hiddenFrameJson, metadata: {}, createdAt: new Date() } as unknown as AbuseArtifact;
		const artifacts = [artifact, pngArtifact(78n, secondPng, "website-step2.png"), jsonArtifact];
		const payload = await readyPayload({ evidenceArtifacts: artifacts });
		let uploadIndex = 0;
		const api = gnameApi({
			upload: () => ({ code: 1, msg: "", data: { path: `/upload/lyts/${++uploadIndex}`, uptoken: `tok-${uploadIndex}` } }),
			code: CODE_SENT,
			post: () => ({ code: 1, msg: "ok", data: "GW202612090001" }),
		});
		const preflight = await prepareGnameExternalSubmission({ routeId: 5n, payload }, {
			openSession: api.openSession,
			loadRouteContext: routeContext({ evidenceArtifacts: artifacts }),
			getArtifact: async (_reportId, artifactId) => artifacts.find((a) => a.id === artifactId),
			readCode: async () => "654321",
			renderEvidencePngs: async () => [PNG],
			renderEvidencePdf: async () => Buffer.from("%PDF-1.4\n%%EOF\n"),
			environment: ENVIRONMENT,
		});
		const success = await submit({ routeId: 5n, payload }, preflight);
		await preflight.dispose?.();

		expect(success.attachments?.map((item) => [item.filename, item.mimeType])).toEqual([
			["website-step2.png", "image/png"],
			["technical-evidence-1.png", "image/png"],
			["evidence-dossier.pdf", "application/pdf"],
		]);
		const uploads = api.calls.filter((call): call is Extract<Call, { kind: "upload" }> => call.kind === "upload");
		expect(uploads.map((u) => [u.fieldName, u.file.mimeType])).toEqual([
			["pics", "image/png"],
			["pics", "image/png"],
			["pics", "image/png"],
			["zmwj", "application/pdf"],
		]);
		const post = api.calls.find((call): call is Extract<Call, { kind: "post" }> => call.kind === "post")!;
		expect(post.data).toMatchObject({
			lx: 7,
			pics: ["/upload/lyts/1", "/upload/lyts/2", "/upload/lyts/3"],
			files: { zmwj: ["/upload/lyts/4"] },
		});
		expect(post.data).not.toHaveProperty("zmwj");
		expect(String(post.data.sm)).toContain(CASE_PAGE);
	});
});
