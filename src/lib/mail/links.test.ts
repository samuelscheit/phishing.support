import { expect, test } from "bun:test";

import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { getMailWebsiteUrls } from "./parse";
import { parseMail } from "./ai";
import { handOffMailLinks } from "./links";
import { createWebsiteSubmission } from "../submissions/website";
import { runQueuedVisits } from "../website/visit_queue/test_helpers";

useTemporaryDatabase();

const noOrigin = { getInfo: async () => ({ ip_rdaps: [] }) };

/** The body of submission 375160822747370869, as received. */
const SHARE_GOOGLE_EML = [
	"From: SKill Express <geostatgem@gmail.com>",
	"To: Recipient <recipient@example.test>",
	"Subject: Thank You for Contacting SKill Express",
	"MIME-Version: 1.0",
	'Content-Type: multipart/alternative; boundary="b"',
	"",
	"--b",
	"Content-Type: text/plain; charset=utf-8",
	"Content-Transfer-Encoding: quoted-printable",
	"",
	"Hi =D0=A3 =D0=B2=D0=B0=D1=81 https://share.=",
	"google/xnf72t40tx4fzvKM2 Kessler,",
	"Contact us at Geostatgem@gmail.com.",
	"--b",
	"Content-Type: text/html; charset=utf-8",
	"Content-Transfer-Encoding: quoted-printable",
	"",
	'<p>Hi <a href=3D"https://share.google/xnf72t40tx4fzvKM2" target=3D"_blank">https://share.google/xnf72t40tx4fzvKM2</a> Kessler,</p>',
	'<p><a href=3D"mailto:Geostatgem@gmail.com">Geostatgem@gmail.com</a></p>',
	"--b--",
	"",
].join("\r\n");

test("a link in both mail parts is one web page; mailto links are not pages", async () => {
	const mail = await parseMail(SHARE_GOOGLE_EML, noOrigin);
	expect(getMailWebsiteUrls(mail)).toEqual(["https://share.google/xnf72t40tx4fzvKM2"]);
});

test("a plain-text mail's URLs are found, without the sentence punctuation after them", async () => {
	const mail = await parseMail([
		"From: Sender <sender@example.test>",
		"Subject: Verify",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Verify now: https://kit.example.com/login?id=1. Or (https://bit.ly/AbC).",
		"",
	].join("\r\n"), noOrigin);
	expect(getMailWebsiteUrls(mail)).toEqual(["https://kit.example.com/login?id=1", "https://bit.ly/AbC"]);
});

test("images and stylesheets are not linked pages", () => {
	expect(getMailWebsiteUrls({
		text: "Logo: https://buy-static.norton.com/norton/ps/bb/frhard/360/images/Norton-Horizontal-Dark.png and https://cdn.example.com/style.css?v=1",
		html: '<img src="https://cdn.example.com/logo.png"><link href="https://cdn.example.com/a.css"><a href="https://cdn.example.com/banner.jpg">img</a><a href="javascript:void(0)">x</a><a href=" https://kit.example.com/ ">y</a>',
	})).toEqual(["https://kit.example.com/"]);
});

test("a share.google link opens its own case even after another share.google code was judged a prank", async () => {
	// Submission 362635609681956871: an earlier share.google code led to a troll page and was marked invalid.
	const { id: prankId } = await createWebsiteSubmission({ url: "https://share.google/ZAq2FghpGquJH6ShL" });
	await SubmissionsEntity.update(prankId, { status: "invalid" });

	const started: string[] = [];
	const mail = await parseMail(SHARE_GOOGLE_EML, noOrigin);
	const linked = await handOffMailLinks({
		mail,
		submissionId: 375160822747370869n,
		reporter: {},
		createWebsite: createWebsiteSubmission,
	});
	await runQueuedVisits(async ({ url }) => started.push(url));

	expect(linked).toHaveLength(1);
	expect(linked[0]!.url).toBe("https://share.google/xnf72t40tx4fzvKM2");
	const first = linked[0]!;
	if (!("submissionId" in first)) throw new Error("Expected the linked page to have a case.");
	expect(first.submissionId).not.toBe(prankId.toString());
	expect(started).toEqual(["https://share.google/xnf72t40tx4fzvKM2"]);
	const created = await SubmissionsEntity.get(BigInt(first.submissionId));
	expect(created?.source).toBe("email:375160822747370869");
	expect(created?.dedupeKey).toBe("website-share.google/xnf72t40tx4fzvKM2");
});

test("a link that already has a case links that case; one failing link does not drop the others", async () => {
	const { id: existingId } = await createWebsiteSubmission({ url: "https://kit.example.com/login" });
	await SubmissionsEntity.update(existingId, { status: "reported" });

	const linked = await handOffMailLinks({
		mail: { text: "", html: '<a href="https://broken.example.com/">a</a><a href="https://kit.example.com/other">b</a>' } as Parameters<typeof handOffMailLinks>[0]["mail"],
		submissionId: 1n,
		reporter: {},
		createWebsite: async (options) => {
			if (options.url.includes("broken")) throw new Error("database is locked");
			return createWebsiteSubmission(options);
		},
	});

	expect(linked).toEqual([
		{ url: "https://broken.example.com/", error: "Could not open a case for this link. Try again." },
		{ url: "https://kit.example.com/other", submissionId: existingId.toString() },
	]);
});

test("links pointing at Phishing Support itself are never handed off as website submissions", async () => {
	const handed: string[] = [];
	const linked = await handOffMailLinks({
		mail: {
			text: "See https://phishing.support/reports/1 and https://sub.phishing.support/info",
			html: '<a href="https://phishing.support/">home</a><a href="https://evil.example/login">phish</a>',
		} as Parameters<typeof handOffMailLinks>[0]["mail"],
		submissionId: 2n,
		reporter: {},
		createWebsite: async (options) => {
			handed.push(options.url);
			return createWebsiteSubmission(options);
		},
	});

	expect(handed).toEqual(["https://evil.example/login"]);
	expect(linked.map((entry) => entry.url)).toEqual(["https://evil.example/login"]);
});

test("handed-off email links keep reporter country/IP for geo-targeting but drop uploader browser headers", async () => {
	const received: Array<Parameters<typeof createWebsiteSubmission>[0]> = [];
	await handOffMailLinks({
		mail: { text: "", html: '<a href="https://evil.example/invoice">invoice</a>' } as Parameters<typeof handOffMailLinks>[0]["mail"],
		submissionId: 3n,
		reporter: {
			reporterIp: "198.51.100.10",
			reporterCountry: "PL",
			reporterHeaders: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/141.0.0.0" },
		},
		createWebsite: async (options) => {
			received.push(options);
			return createWebsiteSubmission(options);
		},
	});

	expect(received).toHaveLength(1);
	expect(received[0]!.reporterIp).toBe("198.51.100.10");
	expect(received[0]!.reporterCountry).toBe("PL");
	expect(received[0]!.reporterHeaders).toBeUndefined();
});
