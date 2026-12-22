import { describe, expect, test } from "bun:test";

import type { AnalysisClient } from "../analysis/run";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import type { createWebsiteSubmission } from "../submissions/website";
import { analyzeMail, requestedSites } from "./ai";

useTemporaryDatabase();

/** The plain-text body of production case 393546553584784546: a person listing live scam sites for takedown. */
const REQUEST_TEXT = [
	"Submitting live scam/phishing domains for your automated provider reporting",
	"(public submission is fine; reporter is Timo Renard, reporter@example.test):",
	"",
	"https://bkfrick.li/accounts - credential-phishing login sent in advance-fee/romance thread, Nov 2026; still responding 2026-12-21",
	"https://yiazservices.com - fake machinery storefront, published ScamWarners 2026-12-04; support@yiazservices.com; still live 2026-12-21",
	"https://msp-sicherheit.info and https://msp-sicherheit.org - fake recovery-scam firm, ScamWarners 2026-12-08",
	"globalfinancedevelopment.com - fake bank Global Finance Development, $6,500 advance fee demanded",
	"",
	"Registrar reports already filed Dec 9-21, 2026 with no takedown yet. No money sent.",
	"",
	"Thank you.",
].join("\r\n");

const REQUEST_EML = [
	"To: reporter@example.test",
	"Subject: Takedown reports: 8 live scam domains",
	"Message-ID: <c9e93794-d20d-c343-366c-c08eb2717ea6@localhost>",
	"Date: Mon, 21 Dec 2026 23:33:30 +0000",
	"MIME-Version: 1.0",
	"Content-Type: text/plain; charset=utf-8",
	"",
	REQUEST_TEXT,
	"",
].join("\r\n");

/** Answers the free-form analysis with text and the classification with `verdict`. */
function model(verdict: Record<string, unknown>, prompts: string[] = []): AnalysisClient {
	let call = 0;
	return {
		responses: {
			create: async (options: { input: unknown; text?: unknown }) => {
				prompts.push(JSON.stringify(options.input));
				const text = options.text ? JSON.stringify(verdict) : "A person asks Phishing Support to report the scam domains they list.";
				call++;
				return (async function* () {
					yield { type: "response.completed", response: { id: `response-${call}`, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { total_tokens: 10 } } };
				})();
			},
		},
	} as unknown as AnalysisClient;
}

let nextId = 393_600_000_000_000_000n;

async function analyze(verdict: Record<string, unknown>) {
	const id = nextId++;
	await SubmissionsEntity.create({ id, kind: "email", data: { kind: "email" }, dedupeKey: `email:test-${id}`, source: "imap:phishing.report:1:1", reporterCountry: "DE", reporterHeaders: { "user-agent": "Mail" } });
	const opened: Array<Parameters<typeof createWebsiteSubmission>[0]> = [];
	let caseId = 393_700_000_000_000_000n + id % 1000n * 100n;
	const createWebsite = (async (options: Parameters<typeof createWebsiteSubmission>[0]) => {
		opened.push(options);
		return { id: caseId++ };
	}) as unknown as typeof createWebsiteSubmission;
	const prompts: string[] = [];
	await analyzeMail(REQUEST_EML, id, {}, { analysisClient: model(verdict, prompts), renderMail: async () => { throw new Error("no browser in tests"); }, createWebsite });
	const submission = await SubmissionsEntity.get(id);
	return { id, submission, opened, prompts, email: submission?.data.kind === "email" ? submission.data.email : undefined };
}

describe("a person's mail asking to take down the sites it lists (production cases 393546553584784546, 393563911871272876)", () => {
	test("opens a website case for each site it names and collects the mail into them, without reporting the mail itself", async () => {
		const { id, submission, opened, prompts, email } = await analyze({
			verdict: "takedown_request",
			takedownSites: [
				"https://bkfrick.li/accounts",
				"https://yiazservices.com",
				"https://msp-sicherheit.info",
				"https://msp-sicherheit.org",
				// Named without a scheme in the mail.
				"globalfinancedevelopment.com",
				// A source the person cites by name only, and a site the mail never names: the model invented their addresses.
				"https://www.scamwarners.com/",
				"https://invented-by-the-model.example/",
				// Our own site is never a case.
				"https://phishing.support/",
			],
		});

		expect(opened.map(({ url }) => url)).toEqual([
			"https://bkfrick.li/accounts",
			"https://yiazservices.com/",
			"https://msp-sicherheit.info/",
			"https://msp-sicherheit.org/",
			"https://globalfinancedevelopment.com/",
		]);
		// Each case is the mail's, counted against its sender, and opened as a victim's browser would (no uploader headers).
		for (const options of opened) {
			expect(options.source).toBe(`email:${id}`);
			expect(options.reporterCountry).toBe("DE");
			expect(options.reporterHeaders).toBeUndefined();
		}
		expect(submission?.status).toBe("collected");
		expect(submission?.info).toBe("A request to take down the 5 sites it names, not a phishing mail itself: each site is visited and judged in its own case, which reports what its page confirms.");
		expect(email?.linkedWebsites?.map(({ url }) => url)).toEqual(opened.map(({ url }) => url));
		// The classifier is asked to tell a takedown request from a lure and to list only the sites, not the cited sources.
		const classification = prompts.find((prompt) => prompt.includes("takedown_request"))!;
		expect(classification).toContain("none of the registries, articles, or other sources cited as evidence");
		expect(classification).toContain("A phishing email forwarded with a note asking to take it down is \\\"phishing\\\"");
	});

	test("a takedown request naming no site the mail actually contains is judged as the mail it is: invalid, no cases", async () => {
		const { submission, opened } = await analyze({ verdict: "takedown_request", takedownSites: ["https://invented-by-the-model.example/"] });
		expect(opened).toEqual([]);
		expect(submission?.status).toBe("invalid");
	});

	test("a benign mail opens no cases", async () => {
		const { submission, opened } = await analyze({ verdict: "benign", takedownSites: [] });
		expect(opened).toEqual([]);
		expect(submission?.status).toBe("invalid");
	});

	test("an answer outside the verdicts fails the analysis instead of guessing", async () => {
		const { submission, opened } = await analyze({ phishing: false });
		expect(opened).toEqual([]);
		expect(submission?.status).toBe("failed");
		expect(submission?.info).toContain("Failed to classify email");
	});
});

describe("requestedSites", () => {
	const mail = { subject: "Takedown", text: "Please remove www.Fake-Bank.example and http://kit.example/login?x=1 (see ftp://files.example).", html: "" };

	test("keeps each http(s) site the mail names, once, with or without a scheme or www", () => {
		expect(requestedSites(mail, ["fake-bank.example", "https://www.fake-bank.example/", "http://kit.example/login?x=1", "fake-bank.example"])).toEqual([
			"https://fake-bank.example/",
			"https://www.fake-bank.example/",
			"http://kit.example/login?x=1",
		]);
	});

	test("drops other schemes, bare words, hosts the mail never names, and our own site", () => {
		expect(requestedSites({ ...mail, text: `${mail.text} https://phishing.support/report` }, ["ftp://files.example", "localhost", "https://elsewhere.example/", "https://phishing.support/report", "not a url at all"])).toEqual([]);
	});
});
