import { describe, expect, spyOn, test } from "bun:test";
import * as config from "./config";

import { mailModel } from "./test_helpers";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { AbuseWorker } from "../abuse/worker";
import { createEmailSubmissionFromEml } from "../submissions/email";
import type { WebsiteSubmissionOptions } from "../submissions/website";
import { requestedSites } from "./ai";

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

let nextId = 393_600_000_000_000_000n;

async function analyze(verdict: Record<string, unknown>) {
	const uid = nextId++;
	const id = await createEmailSubmissionFromEml(`X-Fixture: ${uid}\r\n${REQUEST_EML}`, {
		source: `imap:phishing.report:1:${uid}`, reporterCountry: "DE", reporterHeaders: { "user-agent": "Mail" },
	});
	const opened: WebsiteSubmissionOptions[] = [];
	const prompts: string[] = [];
	const worker = new AbuseWorker({ mail: {
		analysisClient: mailModel(verdict, prompts),
		renderMail: async () => { throw new Error("no browser in tests"); },
		createWebsite: async (options) => {
			opened.push(options);
			return { id: uid + BigInt(opened.length) };
		},
	} });
	expect(await worker.processOne({ jobTypes: ["analyze_email"] })).toBeTrue();
	const submission = await SubmissionsEntity.get(id);
	return { id, submission, opened, prompts, email: submission?.data.kind === "email" ? submission.data.email : undefined };
}

describe("a person's mail asking to take down the sites it lists (production cases 393546553584784546, 393563911871272876)", () => {
	test("addresses in unverified MIME headers never receive unsolicited notifications", async () => {
		const sent: string[][] = [];
		const sender = spyOn(config, "smtpSender").mockReturnValue("report@example.org");
		const envelope = spyOn(config, "smtpReturnPath").mockReturnValue("report@example.org");
		const transport = spyOn(config, "smtpTransport").mockReturnValue({
			sendMail: async (message) => { sent.push(message.envelope.to); return {}; },
		});
		try {
			await analyze({ verdict: "benign", takedownSites: [] });
			await analyze({ verdict: "takedown_request", takedownSites: ["https://bkfrick.li/accounts"] });
			expect(sent).toEqual([]);
		} finally {
			sender.mockRestore();
			envelope.mockRestore();
			transport.mockRestore();
		}
	});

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
		expect(submission?.info).toBe("This email requests a takedown. Each of its 5 links has a case where you can follow the checks.");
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
