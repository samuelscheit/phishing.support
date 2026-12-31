import { describe, expect, test } from "bun:test";

import { BrowserFormError } from "./browser_form";
import {
	anonymousRealmId,
	cleanDnsForm,
	cleanDnsFormUrl,
	cleanDnsReportData,
	cleanDnsReportId,
	cleanDnsReportIdsIn,
	cleanDnsTypeOf,
	fileCleanDnsReport,
	prepareCleanDnsFiling,
	reporterIp,
	uploadEvidence,
	type CleanDnsFiling,
	type CleanDnsReport,
} from "./cleandns";
import { cleanDnsAnswer, fakeCleanDnsSession, REALM, TOKEN } from "./cleandns_testing";
import { PNG } from "./testing";
import { ProviderSubmissionNeedsHumanError, ProviderSubmissionRejectedError, ProviderSubmissionNotSentError } from "../submission_contracts";

const FORM = cleanDnsForm("namecom", "Name.com");
const FILE = { filename: "name_com_report_9_abc.png", mimeType: "image/png", base64: PNG.toString("base64") };
const NOW = Date.parse("2026-12-06T09:00:00.000Z");
const ID = "6932f0101122334455667788";
const FILING: CleanDnsFiling = { reportId: ID, realmId: REALM, evidence: [`https://storage.googleapis.com/abuse-snapshots/evidence/pep.snacks1.com-${ID}-0.png`], ip: "109.199.115.133", captcha: TOKEN };
const REPORT: CleanDnsReport = {
	type: "phishing",
	actor: { url: "https://pep.snacks1.com/login", host: "pep.snacks1.com", domain: "snacks1.com" },
	foundAt: "2026-12-05T14:01:02.345Z",
	description: "Reference: PS-8fc84cc01019-R7\n\nThe page impersonates PepsiCo.",
	brand: "Pepsico",
	reporter: { name: "Phishing Support", email: "Support@Phishing.Support " },
};

describe("the form's contract", () => {
	test("the page of a type, and the type of an allegation", () => {
		expect(cleanDnsFormUrl(FORM, "phishing")).toBe("https://abuse.cleandns.space/namecom/phishing");
		expect(cleanDnsFormUrl(FORM, "malware")).toBe("https://abuse.cleandns.space/namecom/malware");
		expect(cleanDnsTypeOf("malware")).toBe("malware");
		for (const category of ["phishing", "fraud", "impersonation", "other", undefined]) expect(cleanDnsTypeOf(category)).toBe("phishing");
	});

	test("a report ID is an ObjectId: seconds in hex, then 8 random bytes", () => {
		expect(cleanDnsReportId(NOW, Uint8Array.from([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]))).toBe(`${Math.floor(NOW / 1000).toString(16)}1122334455667788`);
		expect(cleanDnsReportId(0, new Uint8Array(8))).toBe("0".repeat(24));
		expect(cleanDnsReportId(NOW)).toMatch(/^6b152410[0-9a-f]{16}$/);
		expect(cleanDnsReportId(NOW)).not.toBe(cleanDnsReportId(NOW));
		expect(() => cleanDnsReportId(NOW, new Uint8Array(7))).toThrow("8 random bytes");
	});

	test("report IDs a mail quotes, lower-cased and once each; nothing shorter or longer", () => {
		expect(cleanDnsReportIdsIn(`Report ${ID.toUpperCase()} received. ID: ${ID}.`)).toEqual([ID]);
		expect(cleanDnsReportIdsIn(`${ID}0 and ${ID.slice(1)} and #${ID}x`)).toEqual([]);
	});
});

describe("the preflight's steps", () => {
	test("an anonymous session's user, from a string or the first of a list", async () => {
		const fake = fakeCleanDnsSession(FORM);
		expect(await anonymousRealmId(fake.session, FORM)).toBe(REALM);
		expect(fake.requests[0]).toMatchObject({ method: "POST", url: "https://dal-api.cleandns.space/session/create", headers: { authorization: "Anonymous" }, credentials: undefined });
		const listed = fakeCleanDnsSession(FORM, () => cleanDnsAnswer({ identity: { stitch_id: [REALM, "anonymous-other"] } }));
		expect(await anonymousRealmId(listed.session, FORM)).toBe(REALM);
	});

	test("no session: a status, a missing or odd identity is an error", async () => {
		for (const answer of [cleanDnsAnswer({ identity: { stitch_id: REALM } }, 500), cleanDnsAnswer({}), cleanDnsAnswer({ identity: { stitch_id: "user-1" } }), cleanDnsAnswer({ identity: { stitch_id: 7 } }), { status: 200, text: "<html>", json: undefined, headers: {} }]) {
			await expect(anonymousRealmId(fakeCleanDnsSession(FORM, () => answer).session, FORM)).rejects.toThrow("gave no anonymous session");
		}
	});

	test("the screenshot goes to the URL CleanDNS signs for the bundle's key, without cookies, and is named by its public URL", async () => {
		const fake = fakeCleanDnsSession(FORM);
		const url = await uploadEvidence(fake.session, FORM, { host: "pep.snacks1.com", reportId: ID, index: 0, file: FILE });
		const key = `evidence/pep.snacks1.com-${ID}-0.png`;
		expect(url).toBe(`https://storage.googleapis.com/abuse-snapshots/${key}`);
		expect(fake.requests[0]).toMatchObject({ method: "POST", url: "https://dal-api.cleandns.space/dal/functions/abuseForm_getSignedUrl", json: { key, bucket: "abuse-snapshots" } });
		expect(fake.requests[1]).toMatchObject({ method: "PUT", credentials: "omit", binary: { base64: FILE.base64, mimeType: "image/png" } });
		expect(fake.requests[1]!.url.startsWith(`https://abuse-snapshots.storage.googleapis.com/${key}?X-Amz-Algorithm=`)).toBeTrue();
		const jpeg = fakeCleanDnsSession(FORM);
		expect(await uploadEvidence(jpeg.session, FORM, { host: "a.com", reportId: ID, index: 1, file: { ...FILE, filename: "shot.jpeg", mimeType: "image/jpeg" } })).toBe(`https://storage.googleapis.com/abuse-snapshots/evidence/a.com-${ID}-1.jpeg`);
	});

	test("an unsigned, foreign or refused upload is an error", async () => {
		const signed = (url: unknown) => fakeCleanDnsSession(FORM, (request) => request.url.endsWith("abuseForm_getSignedUrl") ? cleanDnsAnswer(url) : undefined).session;
		const upload = (session: ReturnType<typeof signed>) => uploadEvidence(session, FORM, { host: "a.com", reportId: ID, index: 0, file: FILE });
		await expect(upload(signed({ url: "x" }))).rejects.toThrow("signed no upload URL");
		await expect(upload(signed("https://evil.example/evidence/a.com-x-0.png?sig"))).rejects.toThrow("signed no upload URL");
		await expect(upload(signed(`https://abuse-snapshots.storage.googleapis.com/evidence/other.png?sig`))).rejects.toThrow("signed no upload URL");
		const refused = fakeCleanDnsSession(FORM, (request) => request.url.endsWith("abuseForm_getSignedUrl") ? cleanDnsAnswer({ error: "denied" }, 403) : undefined).session;
		await expect(upload(refused)).rejects.toThrow("abuseForm_getSignedUrl answered HTTP 403");
		const forbidden = fakeCleanDnsSession(FORM, (request) => request.method === "PUT" ? { status: 403, text: "<Error>SignatureDoesNotMatch</Error>", json: undefined, headers: {} } : undefined).session;
		await expect(upload(forbidden)).rejects.toThrow("upload to CleanDNS's storage answered HTTP 403: <Error>SignatureDoesNotMatch</Error>");
	});

	test("the address as the echo sees it, without cookies; like the bundle, 0.0.0.0 when the echo fails", async () => {
		const fake = fakeCleanDnsSession(FORM);
		expect(await reporterIp(fake.session, FORM)).toBe("109.199.115.133");
		expect(fake.requests[0]).toMatchObject({ method: "GET", url: "https://api.ipify.org", credentials: "omit" });
		const echo = (answer: ReturnType<typeof cleanDnsAnswer> | Error) => reporterIp(fakeCleanDnsSession(FORM, () => answer).session, FORM);
		expect(await echo({ status: 200, text: "2a02:c207:2235:1::1", json: undefined, headers: {} })).toBe("2a02:c207:2235:1::1");
		expect(await echo({ status: 200, text: "<html>blocked</html>", json: undefined, headers: {} })).toBe("0.0.0.0");
		expect(await echo({ status: 503, text: "109.199.115.133", json: undefined, headers: {} })).toBe("0.0.0.0");
		expect(await echo(new BrowserFormError("request", "X: the request to / failed (Failed to fetch)"))).toBe("0.0.0.0");
		await expect(echo(new Error("canceled"))).rejects.toThrow("canceled");
	});

	test("prepareCleanDnsFiling: session, upload, address, then the Enterprise token last", async () => {
		const fake = fakeCleanDnsSession(FORM);
		const filing = await prepareCleanDnsFiling(fake.session, FORM, { host: "pep.snacks1.com", file: FILE, now: NOW });
		expect(filing).toMatchObject({ realmId: REALM, ip: "109.199.115.133", captcha: TOKEN });
		expect(filing.reportId).toMatch(/^6b152410[0-9a-f]{16}$/);
		expect(filing.evidence).toEqual([`https://storage.googleapis.com/abuse-snapshots/evidence/pep.snacks1.com-${filing.reportId}-0.png`]);
		expect(fake.requests.map((request) => `${request.method} ${new URL(request.url).host}${new URL(request.url).pathname}`)).toEqual([
			"POST dal-api.cleandns.space/session/create",
			"POST dal-api.cleandns.space/dal/functions/abuseForm_getSignedUrl",
			`PUT abuse-snapshots.storage.googleapis.com/evidence/pep.snacks1.com-${filing.reportId}-0.png`,
			"GET api.ipify.org/",
		]);
		expect(fake.evaluated).toEqual([{ siteKey: "6Lcl2cAbAAAAAKwwFmX9syDSQmvtWVYdnNTzVjuF", action: "submit_report", timeoutMs: 30_000, enterprise: true }]);
		expect(fake.requests.some((request) => request.url.endsWith("abuseForm_createClientAbuseReport"))).toBeFalse();
	});
});

describe("the report", () => {
	test("reportData is the bundle's, field for field, in Extended JSON", () => {
		expect(cleanDnsReportData(FORM, REPORT, FILING, NOW)).toEqual({
			_id: { $oid: ID },
			ts: { $date: "2026-12-06T09:00:00.000Z" },
			realmId: REALM,
			token: "n/a",
			client: { code: "namecom", name: "Name.com" },
			abuse: { ongoing: true, class: "Content", type: "Phishing", date: { $date: "2026-12-05T14:01:02.345Z" }, description: REPORT.description, target: "Pepsico" },
			reporter: { email: "support@phishing.support", name: "Phishing Support", phone: "", ip: "109.199.115.133" },
			actors: [{ domain: "snacks1.com", url: "https://pep.snacks1.com/login", tld: "com" }],
			version: 2,
			source: "https://abuse.cleandns.space/namecom/phishing",
			submit: true,
			evidence: FILING.evidence,
			autoEscalate: false,
			success: false,
			captcha: TOKEN,
		});
	});

	test("a malware report names no brand; a multi-label suffix keeps its whole tld", () => {
		const data = cleanDnsReportData(FORM, { ...REPORT, type: "malware", brand: null, actor: { url: "https://x.example.co.uk/a", host: "x.example.co.uk", domain: "example.co.uk" } }, FILING, NOW) as Record<string, any>;
		expect(data.abuse).toEqual({ ongoing: true, class: "Content", type: "Malware", date: { $date: REPORT.foundAt }, description: REPORT.description });
		expect(data.actors).toEqual([{ domain: "example.co.uk", url: "https://x.example.co.uk/a", tld: "co.uk" }]);
		expect(data.source).toBe("https://abuse.cleandns.space/namecom/malware");
	});

	const file = (answer: ReturnType<typeof cleanDnsAnswer> | Error, filing = FILING) => {
		const fake = fakeCleanDnsSession(FORM, (request) => request.url.endsWith("abuseForm_createClientAbuseReport") ? answer : undefined);
		return { fake, result: fileCleanDnsReport(fake.session, FORM, "Name.com", REPORT, filing, NOW) };
	};

	test("okay is the report filed under the client's ID, posted once with the report data", async () => {
		const { fake, result } = file(cleanDnsAnswer({ okay: true }));
		expect(await result).toEqual({ reportId: ID });
		expect(fake.requests).toHaveLength(1);
		expect(fake.requests[0]).toMatchObject({ method: "POST", url: "https://dal-api.cleandns.space/dal/functions/abuseForm_createClientAbuseReport", json: { reportData: cleanDnsReportData(FORM, REPORT, FILING, NOW) } });
	});

	test("the form's refusal is a rejection; a refused bot check is tried again, a spam verdict goes to a person", async () => {
		const refused = await file(cleanDnsAnswer({ okay: false, error: "Invalid actor domain" })).result.catch((error) => error);
		expect(refused).toBeInstanceOf(ProviderSubmissionRejectedError);
		expect(refused.message).toBe("Name.com's abuse form (CleanDNS) refused the report: Invalid actor domain");
		for (const error of ["reCAPTCHA verification failed", "Suspected bot"]) {
			expect(await file(cleanDnsAnswer({ okay: false, error })).result.catch((caught) => caught), error).toBeInstanceOf(ProviderSubmissionNotSentError);
		}
		expect(await file(cleanDnsAnswer({ okay: false, error: "spam detected" })).result.catch((caught) => caught)).toBeInstanceOf(ProviderSubmissionNeedsHumanError);
	});

	test("everything else is ambiguous, never a rejection", async () => {
		const cases: Array<[string, ReturnType<typeof cleanDnsAnswer> | Error]> = [
			["okay without boolean", cleanDnsAnswer({ okay: "true" })],
			["refusal without error", cleanDnsAnswer({ okay: false })],
			["refusal with an object error", cleanDnsAnswer({ okay: false, error: { code: 1 } })],
			["HTTP 500 refusal", cleanDnsAnswer({ okay: false, error: "boom" }, 500)],
			["HTTP 401 session expired", cleanDnsAnswer({ error: "Session expired" }, 401)],
			["okay with HTTP 502", cleanDnsAnswer({ okay: true }, 502)],
			["non-JSON", { status: 200, text: "<html>", json: undefined, headers: {} }],
			["null", cleanDnsAnswer(null)],
			["request failed", new BrowserFormError("request", "Name.com: the request to /dal/functions/abuseForm_createClientAbuseReport failed (Failed to fetch)")],
		];
		for (const [name, answer] of cases) {
			const error = await file(answer).result.catch((caught) => caught);
			expect(error, name).toBeInstanceOf(Error);
			expect(error, name).not.toBeInstanceOf(ProviderSubmissionRejectedError);
			expect(error, name).not.toBeInstanceOf(ProviderSubmissionNeedsHumanError);
		}
	});

	test("a malformed report ID never reaches CleanDNS", async () => {
		const { fake, result } = file(cleanDnsAnswer({ okay: true }), { ...FILING, reportId: "x" });
		await expect(result).rejects.toThrow("report ID x is malformed");
		expect(fake.requests).toEqual([]);
	});
});
