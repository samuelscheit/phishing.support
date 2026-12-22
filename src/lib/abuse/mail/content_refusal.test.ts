import { describe, expect, test } from "bun:test";
import { parse } from "tldts";

import { registrableDomain } from "../security/security";
import { isContentRefusal, isReplyContentRefusal, unlinkedDraft, unlinkedHost, unlinkedTexts } from "./content_refusal";

describe("isContentRefusal", () => {
	test("a spam filter's refusal of the mail, or of a blocklisted URL in it", () => {
		for (const diagnostic of [
			"smtp; 550 5.7.0 Rejected by spam filter",
			"smtp; 550 Message rejected as spam (score: 14.0)",
			"550 5.7.350 Remote server returned message detected as spam",
			"554 5.7.1 Spam message rejected",
			"552 5.2.0 A URL contained in this message is blacklisted by Spamhaus DBL",
			"554 5.7.1 Message rejected: contains a blocklisted domain",
			"550 5.7.1 Rejected: listed in multi.surbl.org",
			"550 5.7.1 URIBL listed URL in message body",
			"550 5.7.1 Message evaluated as suspicious and rejected",
			"554 5.7.1 Suspicious content detected",
			// Google Workspace BlockedMessage (abuse@cosmotown.com, abuse@kalada.net)
			"552-5.7.0 This message was blocked because its content presents a potential security issue. To review our message content and attachment content guidelines, go to https://support.google.com/mail/?p=BlockedMessage",
			// Rspamd content filter rejection (abuse@blatant.host)
			"554 5.7.1 rejected by rspamd filter",
		]) expect(isContentRefusal(diagnostic)).toBe(true);
	});

	test("a refusal of the mailbox, the sender's address or an attachment is not", () => {
		for (const diagnostic of [
			"550 5.1.1 <abuse@x.example>: Recipient address rejected: User unknown in virtual mailbox table",
			"554 5.7.1 Service unavailable; Client host [109.199.115.133] blocked using zen.spamhaus.org",
			"550 5.7.1 [CS101] Message rejected due to local policy",
			"550 Attached file 'phishing-email.eml' has disallowed extension",
			"552 5.2.2 Mailbox full",
			"550 5.7.1 Your IP is listed as spam source",
			"550 5.7.1 Your IP had suspicious activity",
			"554 5.7.1 Sender domain blacklisted",
			"554 5.7.1 Your IP is blocked by rspamd",
		]) expect(isContentRefusal(diagnostic)).toBe(false);
	});
});

describe("isReplyContentRefusal", () => {
	test("detects provider replies rejecting or closing our report as suspicious or spam", () => {
		for (const reply of [
			// Gransy / regtons.com (case 389393374173466696)
			"Vážený zákazníku, přijali jsme Váš dotaz/požadavek pod číslem [Abuse@15900224], ale tato zpráva byla vyhodnocena jako podezřelá a uzavřena. --------------------------- Dear Customer, We have received your email message, our ID: [Abuse@15900224], but your meessage was evaluated as suspicious and closed.",
			"Vážený zákazníku, tato zpráva byla vyhodnocena jako podezřelá a uzavřena.",
			"Your message was flagged as suspicious and closed.",
			"Your email was blocked by our spam filter.",
			"Your email was rejected by rspamd filter.",
			"This email contains a suspicious link and could not be processed.",
			"Ihre Nachricht wurde als verdächtig eingestuft und geschlossen.",
			"Votre message a été classé comme suspect et fermé.",
			"Su mensaje fue evaluado como sospechoso y cerrado.",
		]) expect(isReplyContentRefusal(reply)).toBe(true);
		// Also matches via the English classifier rationale when the raw reply uses another language.
		expect(isReplyContentRefusal("ご送信いただいたメールは不審な内容のため拒否されました。", "The provider evaluated the email as suspicious and closed the ticket.")).toBe(true);
	});

	test("does not match ordinary rejections discussing suspicious content on the reported website", () => {
		for (const reply of [
			"We reviewed maccy.at and did not find any suspicious content on the website.",
			"We investigated the reported domain and found no suspicious activity.",
			"Thank you for reporting this suspicious website. We have suspended the domain.",
			"We do not handle spam reports; please contact the hosting provider.",
			"We are not the host for this domain.",
			"This mailbox is not monitored. Please submit suspicious URLs via our web form.",
		]) expect(isReplyContentRefusal(reply)).toBe(false);
	});
});

/** Every host a link extractor reads in `text`: a contiguous `label.tld` with a real TLD, in a URL or not. */
function readHosts(text: string): string[] {
	return [...text.matchAll(/(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*[a-z0-9]/gi)].map(([host]) => host.toLowerCase()).filter((host) => parse(host).isIcann);
}

// The report Proton refused (case 387677458209443842, 2026-12-05).
const refused = {
	subject: "[Phishing Support] [PS-51085a001462] Abuse report for direktlieferung.click",
	body: [
		"Hello Leet-185-241-208-0 Abuse Team,",
		"",
		"The phishing.support team is reporting suspected phishing activity involving direktlieferung.click to Leet-185-241-208-0. Public resolver data lists this address as the abuse contact for the target.",
		"",
		"Target: direktlieferung.click",
		"Hosting IP address: 185.241.208.131 (direktlieferung.click resolved to 185.241.208.131 on 2026-12-05; network LEET-185-241-208-0)",
		"Observed URLs:",
		"- https://direktlieferung.click/index.php",
		"- https://WWW.Direktlieferung.click/t8k2x.php?next=pay.direktlieferung.click",
		"Impersonated/legitimate brand reference: https://www.ups.com/",
		"Case details: https://phishing.support/submissions/387677458209443842",
		"",
		"Evidence summary:",
		"Captured evidence indicates that direktlieferung.click impersonates UPS; its kit posts to login.direktlieferung.click and mails abuse@direktlieferung.click.",
		"",
		"Attached evidence: direktlieferung.click.png, direktlieferung.click-1.png, notdirektlieferung.clicker.png.",
		"",
		"Regards,",
		"The phishing.support team",
	].join("\n"),
	recipientLabel: "Leet-185-241-208-0",
};

describe("unlinkedDraft", () => {
	const draft = unlinkedDraft(refused, { reported: ["direktlieferung.click"], keepUrls: ["https://phishing.support", "https://www.ups.com/"] });

	test("leaves no reported host a link extractor reads, in the subject or the body", () => {
		expect(readHosts(draft.subject)).toEqual([]);
		expect(readHosts(draft.body).filter((host) => registrableDomain(host) === "direktlieferung.click")).toEqual([]);
		expect(draft.subject).toBe("[Phishing Support] [PS-51085a001462] Abuse report for direktlieferung . click");
	});

	test("writes URLs without their scheme and keeps their paths, addresses and subdomains readable", () => {
		expect(draft.body).toContain("Target: direktlieferung . click\n");
		expect(draft.body).toContain("- direktlieferung . click/index.php\n");
		expect(draft.body).toContain("- WWW . Direktlieferung . click/t8k2x.php?next=pay . direktlieferung . click\n");
		expect(draft.body).toContain("posts to login . direktlieferung . click and mails abuse@direktlieferung . click.");
		expect(draft.body).not.toMatch(/https?:\/\/[^\s]*direktlieferung/i);
		expect(draft.body).toContain("Attached evidence: direktlieferung . click.png, direktlieferung . click-1.png, notdirektlieferung.clicker.png.");
	});

	test("keeps the case page, the brand's site and the hosting address as they are", () => {
		expect(readHosts(draft.body).sort()).toEqual(["phishing.support", "phishing.support", "phishing.support", "www.ups.com"]);
		expect(draft.body).toContain("Case details: https://phishing.support/submissions/387677458209443842");
		expect(draft.body).toContain("Impersonated/legitimate brand reference: https://www.ups.com/");
		expect(draft.body).toContain("Hosting IP address: 185.241.208.131 (direktlieferung . click resolved to 185.241.208.131");
	});

	test("says after the greeting how the names are written", () => {
		const [greeting, note, next] = draft.body.split("\n\n");
		expect(greeting).toBe("Hello Leet-185-241-208-0 Abuse Team,");
		expect(note).toContain("refused our earlier report as spam");
		expect(note).toContain("(direktlieferung . click)");
		expect(readHosts(note!)).toEqual([]);
		expect(next).toStartWith("The phishing.support team is reporting");
		expect(draft.recipientLabel).toBe(refused.recipientLabel);
	});

	test("an IP target's report unlinks the hosts its URLs name", () => {
		const ipDraft = unlinkedDraft({
			subject: "Abuse report for 185.241.208.131",
			body: "Hello,\n\nObserved URLs:\n- https://evil.example.net/a\n- http://185.241.208.131/b\n\nRegards",
			recipientLabel: "Host",
		}, { reported: ["185.241.208.131"], keepUrls: ["https://phishing.support"] });
		expect(ipDraft.subject).toBe("Abuse report for 185.241.208.131");
		expect(ipDraft.body).toContain("- evil . example . net/a\n- http://185.241.208.131/b");
		expect(ipDraft.body).toContain("(evil . example . net)");
	});

	test("a draft naming no host to unlink comes back as it is", () => {
		const plain = { subject: "Abuse report for 185.241.208.131", body: "Hello,\n\nCase details: https://phishing.support/submissions/1\n\nRegards", recipientLabel: "Host" };
		expect(unlinkedDraft(plain, { reported: ["185.241.208.131"], keepUrls: ["https://phishing.support"] })).toBe(plain);
	});

	test("a later message's texts are unlinked together, also hosts an IP target's observed URLs name without a link", () => {
		const params = { reported: ["185.241.208.131", "https://direktlieferung.click/index.php"], keepUrls: ["https://phishing.support"] };
		expect(unlinkedTexts(["Re: report for direktlieferung.click", "Hello,\n\nhttps://direktlieferung.click/index.php is still up."], params))
			.toEqual(["Re: report for direktlieferung . click", "Hello,\n\ndirektlieferung . click/index.php is still up."]);
		// A host the subject alone names is unlinked because the body links it.
		expect(unlinkedTexts(["Re: evil.example.net", "See https://evil.example.net/a"], { reported: ["185.241.208.131"], keepUrls: [] }))
			.toEqual(["Re: evil . example . net", "See evil . example . net/a"]);
	});
});

test("unlinkedHost puts spaces around every dot", () => {
	expect(unlinkedHost("a.b.example.co.uk")).toBe("a . b . example . co . uk");
});
